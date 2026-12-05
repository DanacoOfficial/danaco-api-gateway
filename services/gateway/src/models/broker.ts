// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/models/broker.ts
// Responsibility:   Model broker: account selection, credential substitution, retries after rejection, streaming and usage measurement.
// Dependencies:     ../config.ts, ../log.ts, ./account-limits.ts, ./exclusion.ts, ./headers.ts, ./pool.ts, ./registry.ts, ./request-info.ts, ./usage.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł realizuje funkcję brokera między użytkownikiem a dostawcą modeli. Dla każdej próby wybiera konto z puli,
// podstawia jego poświadczenie i po odrzuceniu z przyczyny leżącej po stronie konta przechodzi do
// następnego konta aż do upływu dopuszczalnego czasu wyboru. Odpowiedź, także strumieniowa, wraca do
// klienta bez buforowania całej treści, a zużycie tokenów jest odczytywane w trakcie przepływu.

import type { ProviderConfig } from "../config.ts";
import type { Logger } from "../log.ts";
import { AccountLimitsState } from "./account-limits.ts";
import { providerRejection, rejectionReason } from "./exclusion.ts";
import type { LowerHeaders } from "./exclusion.ts";
import { filterResponseHeaders, sanitizeRequestHeaders } from "./headers.ts";
import type { AccountPool, RequestRole } from "./pool.ts";
import { requestSession } from "./pool.ts";
import { aliasResponseStream, providerError, requestModel, rewriteModelInPlace } from "./request-info.ts";
import type { FetchFunction, ProviderRegistry } from "./registry.ts";
import { UsageScanner } from "./usage.ts";
import { GatewayError, readPrefix } from "../util.ts";
import type { UsageMeter } from "./usage.ts";

/** Interfejs opisuje żądanie przekazywane do dostawcy w imieniu użytkownika. */
interface ProviderRequest {
  method: string;
  path: string;
  headers: Headers;
  body: Uint8Array | undefined;
  userId: string;
  role?: RequestRole;
  signal?: AbortSignal | undefined;
}

/** Interfejs zawiera zależności brokera; źródło czasu i procedura oczekiwania są podstawiane w testach. */
interface BrokerOptions {
  registry: ProviderRegistry;
  pool: AccountPool;
  limits: AccountLimitsState;
  meter: UsageMeter;
  config: ProviderConfig;
  log: Logger;
  fetch?: FetchFunction;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Funkcja zwraca kopię nagłówków jako mapę o nazwach zapisanych małymi literami. */
function lowered(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, name) => {
    result[name.toLowerCase()] = value;
  });
  return result;
}

/** Funkcja buduje odpowiedź w kształcie błędu interfejsu Messages, aby klient potraktował ją jak odpowiedź dostawcy. */
function providerStyleError(status: number, type: string, message: string, retryAfterSeconds?: number): Response {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (retryAfterSeconds !== undefined) headers["retry-after"] = String(retryAfterSeconds);
  return new Response(JSON.stringify({ type: "error", error: { type, message } }), { status, headers });
}

/** Funkcja zapisuje czas w sekundach epoki w formacie ISO 8601. */
function isoTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

/** Klasa przekazuje żądania do dostawcy z rotacją kont, ponawianiem i pomiarem zużycia. */
class ModelBroker {
  readonly #o: BrokerOptions;
  readonly #send: FetchFunction;
  readonly #clock: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #alias: { client: string; upstream: string } | undefined;

  /** Konstruktor składa funkcję wysyłania żądań (z opcjonalnym pośrednikiem wyjścia), zegar, oczekiwanie i aliasy modeli. */
  constructor(options: BrokerOptions) {
    this.#o = options;
    const proxy = options.config.egressProxyUrl;
    const base = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
    this.#send = proxy ? (url, init) => base(url, { ...init, proxy } as RequestInit) : base;
    this.#clock = options.clock ?? (() => Date.now() / 1000);
    this.#sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const config = options.config;
    this.#alias = config.aliasEnabled && config.aliasClientPrefix && config.aliasUpstreamPrefix ? { client: config.aliasClientPrefix, upstream: config.aliasUpstreamPrefix } : undefined;
  }

  /** Metoda zamienia nazwę modelu użytą przez klienta na nazwę używaną przez dostawcę. */
  upstreamModel(model: string): string {
    return this.#alias && model.startsWith(this.#alias.client) ? this.#alias.upstream + model.slice(this.#alias.client.length) : model;
  }

  /** Metoda rozstrzyga, co zrobić, gdy pula nie ma konta dla żądania: ponowić, odczekać do odnowienia albo odpowiedzieć błędem. */
  async #unavailable(role: RequestRole, session: string | undefined, model: string, remaining: number): Promise<Response | "retry"> {
    const { pool, limits, config, log } = this.#o;
    const accounts = pool.accounts();
    if (accounts.length === 0) return providerStyleError(503, "api_error", "Żadne konto modelu nie jest skonfigurowane. Ponów żądanie później.");
    const nearest = pool.nextReturn(model, accounts);
    const now = this.#clock();
    const available = pool.order(role, session, model, limits.utilizations()).length > 0;
    if (available && remaining > 0) return "retry";
    if (nearest !== undefined && nearest - now >= 0 && nearest - now < remaining) {
      await this.#sleep(Math.max(config.rotationMinSleepSeconds, nearest - now + config.rotationMinSleepSeconds) * 1000);
      return "retry";
    }
    if (available) {
      const seconds = nearest !== undefined ? Math.max(1, Math.ceil(nearest - now)) : 1;
      log.warn("account_selection_timeout", { model, limit_seconds: config.rotationMaxSeconds });
      return providerStyleError(429, "rate_limit_error", "Wybór konta modelu trwał zbyt długo. Ponów żądanie po czasie podanym w nagłówku Retry-After.", seconds);
    }
    if (nearest === undefined) {
      log.error("all_accounts_need_replacement", { model });
      return providerStyleError(503, "overloaded_error", "Żadne konto modelu nie jest użyteczne. Ponów żądanie po czasie podanym w nagłówku Retry-After.", Math.trunc(config.unknownResetMaxSeconds));
    }
    log.warn("all_accounts_at_limit", { model, renewal: isoTime(nearest) });
    return providerStyleError(429, "rate_limit_error", `Wszystkie konta modelu osiągnęły limit. Ponów żądanie po ${isoTime(nearest)}.`, Math.max(1, Math.ceil(nearest - now)));
  }

  /** Metoda owija odpowiedź dostawcy: zlicza zużycie tokenów w trakcie przepływu i zwalnia konto po zakończeniu treści. */
  #track(response: Response, account: string, model: string, userId: string, started: number, request: ProviderRequest, upstream: AbortController): Response {
    const { pool, meter, log } = this.#o;
    let released = false;
    const scanner = new UsageScanner(response.headers.get("content-type") ?? "", this.#o.config.usageScanLimitBytes);
    /** Funkcja zwalnia konto w puli, zapisuje zużycie i zdarzenie dziennika dokładnie raz po zakończeniu odpowiedzi. */
    const release = (): void => {
      if (released) return;
      released = true;
      pool.release(account);
      const usage = scanner.result();
      void meter.record(userId, account, model, usage);
      log.info("model_request", { user_id: userId, account, model, method: request.method, path: request.path, status: response.status, duration_ms: Math.round((this.#clock() - started) * 1000), input_tokens: usage?.input ?? null, output_tokens: usage?.output ?? null });
    };
    if (!response.body) {
      release();
      return response;
    }
    const reader = response.body.getReader();
    const idleMs = this.#o.config.streamIdleTimeoutSeconds * 1000;
    const body = new ReadableStream<Uint8Array>({
      /** Metoda pobiera kolejny fragment odpowiedzi dostawcy, zlicza zużycie i przekazuje fragment klientowi. */
      async pull(controller) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const silence = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new DOMException("Provider stream idle timeout", "TimeoutError")), idleMs);
        });
        try {
          const { done, value } = await Promise.race([reader.read(), silence]);
          if (done) {
            release();
            controller.close();
          } else {
            scanner.push(value);
            controller.enqueue(value);
          }
        } catch (error) {
          if ((error as Error).name === "TimeoutError") log.warn("provider_stream_idle_timeout", { account, model, idle_seconds: idleMs / 1000 });
          upstream.abort(error);
          release();
          controller.error(error);
        } finally {
          clearTimeout(timer);
        }
      },
      /** Metoda zwalnia konto i przerywa czytanie odpowiedzi dostawcy, gdy klient porzuci odpowiedź. */
      async cancel(reason) {
        release();
        await reader.cancel(reason);
      },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  /** Metoda przygotowuje odpowiedź dla klienta: przepuszcza dozwolone nagłówki i zamienia nazwy modeli według aliasów. */
  #present(response: Response): Response {
    const { config } = this.#o;
    const encoding = (response.headers.get("content-encoding") ?? "identity").toLowerCase();
    const rewrite = this.#alias !== undefined && response.body !== null && encoding === "identity";
    const headers = filterResponseHeaders(response.headers, config.responseHeadersAllowed);
    if (rewrite) headers.delete("content-length");
    const body =
      rewrite && this.#alias && response.body
        ? aliasResponseStream(response.body, this.#alias.upstream, this.#alias.client, (response.headers.get("content-type") ?? "").includes("text/event-stream"))
        : response.body;
    return new Response(body, { status: response.status, statusText: response.statusText, headers });
  }

  /** Metoda przekazuje żądanie do dostawcy, wybierając konto z puli i ponawiając próbę na kolejnych kontach po odrzuceniu. */
  async forward(request: ProviderRequest): Promise<Response> {
    const { registry, pool, limits, config, log } = this.#o;
    const role: RequestRole = request.role ?? "main";
    const lowerIncoming = lowered(request.headers);
    const session = requestSession(lowerIncoming, request.body, config.sessionScanBytes);
    const bodyText = request.body ? new TextDecoder().decode(request.body) : "";
    const model = requestModel(bodyText);
    const outgoing = this.#alias && request.body ? rewriteModelInPlace(request.body, this.#alias.client, this.#alias.upstream) : request.body;
    const upstreamModel = this.upstreamModel(model);
    const tried = new Set<string>();
    const refreshed = new Set<string>();
    const started = this.#clock();
    const rotationMax = config.rotationMaxSeconds;
    pool.touchMain(session);
    for (;;) {
      if (request.signal?.aborted) throw request.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
      const remaining = rotationMax - (this.#clock() - started);
      const account = remaining > 0 ? pool.pick(role, session, upstreamModel, limits.utilizations(), tried) : undefined;
      if (account === undefined) {
        const outcome = await this.#unavailable(role, session, upstreamModel, remaining);
        if (outcome !== "retry") return outcome;
        tried.clear();
        continue;
      }
      tried.add(account);
      const headers = sanitizeRequestHeaders(request.headers, { stripPrefixes: ["x-danaco-"], removed: ["x-service-name"] });
      headers.set("accept-encoding", "identity");
      if (!headers.has("anthropic-version")) headers.set("anthropic-version", config.apiVersion);
      for (const [key, value] of Object.entries(config.extraHeaders)) headers.set(key, value);
      try {
        if (!(await registry.applyAuth(account, headers))) continue;
      } catch (error) {
        log.warn("provider_auth_failed", { account, error: (error as Error).message });
        continue;
      }
      pool.acquire(account);
      const upstream = new AbortController();
      const headerTimer = setTimeout(() => upstream.abort(new DOMException("Provider headers timeout", "TimeoutError")), config.requestTimeoutSeconds * 1000);
      const signal = request.signal ? AbortSignal.any([upstream.signal, request.signal]) : upstream.signal;
      let response: Response;
      try {
        const init: RequestInit = { method: request.method, headers, signal };
        if (outgoing !== undefined && request.method !== "GET" && request.method !== "HEAD") init.body = outgoing as unknown as RequestInit["body"];
        response = await this.#send(config.baseUrl + request.path, init);
      } catch (error) {
        clearTimeout(headerTimer);
        pool.release(account);
        if (upstream.signal.aborted && !request.signal?.aborted) {
          log.warn("provider_headers_timeout", { account, model: upstreamModel, timeout_seconds: config.requestTimeoutSeconds });
          throw new GatewayError(504, "provider_timeout", "Dostawca modelu nie odpowiedział w dopuszczalnym czasie. Ponów żądanie później.");
        }
        throw error;
      }
      clearTimeout(headerTimer);
      const lower: LowerHeaders = lowered(response.headers);
      if (!providerRejection(response.status, lower, config.excludingStatusCodes)) {
        limits.recordResponse(account, response.status, lower, "traffic", upstreamModel);
        pool.accepted(account, role, session);
        return this.#present(this.#track(response, account, upstreamModel, request.userId, started, request, upstream));
      }
      pool.release(account);
      const errorText = new TextDecoder().decode(await readPrefix(response, config.errorReadLimitBytes));
      const error = providerError(errorText);
      if (response.status === 401 && registry.canRefresh(account) && !refreshed.has(account)) {
        refreshed.add(account);
        registry.invalidate(account);
        tried.delete(account);
        continue;
      }
      limits.recordResponse(account, response.status, lower, "traffic", upstreamModel, error);
      const exclusion = pool.reject(account, response.status, lower, upstreamModel, error);
      await registry.persistExclusion(account, exclusion.kind).catch(() => undefined);
      log.warn("provider_rejected", { account, status: response.status, role, model: upstreamModel, exclusion: exclusion.kind, until: Number.isFinite(exclusion.until) ? isoTime(exclusion.until) : null, reason: rejectionReason(lower) });
    }
  }
}

export { ModelBroker, providerStyleError };
export type { BrokerOptions, ProviderRequest };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
