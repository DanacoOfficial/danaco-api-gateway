// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/helpers.ts
// Responsibility:   Test helpers: test gateway with an in-memory database, fake provider and backend, test configuration.
// Dependencies:     ../src/app.ts, ../src/config.ts, ../src/context.ts, ../src/crypto.ts, ../src/log.ts, ../src/models/exclusion.ts, ../src/models/pool.ts, ../src/store.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera wspólne narzędzia testów: budowę bramy z bazą w pamięci, podstawionego dostawcę
// modeli i podstawione zaplecze, wykonywanie żądań bez sieci oraz skrót logowania urządzenia.

import { createHandler } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import type { GatewayConfig } from "../src/config.ts";
import { createContext } from "../src/context.ts";
import type { AppContext } from "../src/context.ts";
import { hashPassword } from "../src/crypto.ts";
import { silentLogger } from "../src/log.ts";
import type { ExclusionOptions } from "../src/models/exclusion.ts";
import type { PoolSettings } from "../src/models/pool.ts";
import type { User } from "../src/store.ts";

const MASTER_KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

/** Interfejs opisuje jedno żądanie odebrane przez podstawionego dostawcę albo zaplecze. */
interface Recorded {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  signal: AbortSignal | undefined;
}

/** Typ opisuje program odpowiadający podstawionej usłudze: dostaje żądanie i numer wywołania. */
type Responder = (request: Recorded, index: number) => Response | Promise<Response>;

/** Interfejs opisuje podstawioną usługę zewnętrzną: zapis żądań i wymienny program odpowiadający. */
interface Fake {
  calls: Recorded[];
  respond: Responder;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
}

/** Funkcja tworzy podstawioną usługę, która zapisuje żądania i odpowiada wskazanym programem. */
function fake(respond: Responder): Fake {
  const state: Fake = {
    calls: [],
    respond,
    fetch: async (url, init) => {
      const headers = new Headers(init.headers);
      let body = "";
      if (init.body instanceof Uint8Array) body = new TextDecoder().decode(init.body);
      else if (typeof init.body === "string") body = init.body;
      else if (init.body && typeof init.body === "object" && "getReader" in init.body) body = await new Response(init.body as ReadableStream).text();
      const call: Recorded = { url, method: init.method ?? "GET", headers, body, signal: init.signal ?? undefined };
      state.calls.push(call);
      return state.respond(call, state.calls.length - 1);
    },
  };
  return state;
}

/** Funkcja buduje odpowiedź JSON modelu z polem zużycia. */
function messageJson(model = "claude-test", input = 11, output = 7): Response {
  return new Response(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model, content: [{ type: "text", text: "ok" }], usage: { input_tokens: input, output_tokens: output } }), {
    status: 200,
    headers: { "content-type": "application/json", "anthropic-ratelimit-unified-5h-utilization": "0.1", "anthropic-ratelimit-unified-5h-reset": String(Math.floor(Date.now() / 1000) + 3600) },
  });
}

/** Funkcja buduje odpowiedź strumieniową SSE zgodną z interfejsem Messages. */
function messageStream(model = "claude-test", input = 5, output = 9): Response {
  const events = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_s", model, usage: { input_tokens: input, output_tokens: 1 } } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "cześć" } })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: output } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    /** Metoda czeka krótko i przekazuje kolejne zdarzenie strumienia SSE. */
    async pull(controller) {
      if (index >= events.length) return controller.close();
      await new Promise((resolve) => setTimeout(resolve, 5));
      controller.enqueue(encoder.encode(events[index++] as string));
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Interfejs opisuje gotową do użycia bramę testową. */
interface Harness {
  ctx: AppContext;
  config: GatewayConfig;
  provider: Fake;
  backend: Fake;
  call(method: string, path: string, options?: { headers?: Record<string, string>; body?: unknown; raw?: string; ip?: string }): Promise<Response>;
  json(method: string, path: string, options?: { headers?: Record<string, string>; body?: unknown }): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }>;
  createUser(email: string, options?: { plan?: string; admin?: boolean; password?: string }): Promise<User>;
  login(email: string): Promise<{ access: string; refresh: string }>;
  close(): Promise<void>;
}

/** Funkcja buduje bramę testową; `env` nadpisuje ustawienia konfiguracji, a `backends` włącza zaplecza. */
async function createHarness(env: Record<string, string> = {}, options: { backends?: boolean; account?: boolean } = {}): Promise<Harness> {
  const provider = fake(() => messageJson());
  const backend = fake(() => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
  const backendEnv: Record<string, string> =
    options.backends === false
      ? {}
      : { DANACO_API_GATEWAY_BACKEND_MCP_URL: "http://mcp.test", DANACO_API_GATEWAY_BACKEND_MCP_KEY: "mcp-secret", DANACO_API_GATEWAY_BACKEND_COMPONENTS_URL: "http://components.test" };
  const config = loadConfig({
    DANACO_API_GATEWAY_MASTER_KEY: MASTER_KEY,
    DANACO_API_GATEWAY_DATABASE_URL: "sqlite::memory:",
    DANACO_API_GATEWAY_PUBLIC_URL: "https://gateway.test",
    DANACO_API_GATEWAY_PROVIDER_BASE_URL: "http://provider.test",
    DANACO_API_GATEWAY_MIN_PASSWORD_LENGTH: "8",
    DANACO_API_GATEWAY_TOKEN_CACHE_SECONDS: "0",
    DANACO_API_GATEWAY_CLIENT_QUEUE_TIMEOUT_SECONDS: "0",
    ...backendEnv,
    ...env,
  });
  const ctx = await createContext(config, { log: silentLogger(), providerFetch: provider.fetch, backendFetch: backend.fetch });
  const handler = createHandler(ctx);
  if (options.account !== false) await ctx.registry.add({ name: "account-1", kind: "apiKey", credential: { apiKey: "sk-ant-test-one" } });
  let counter = 0;
  const call: Harness["call"] = async (method, path, opts = {}) => {
    counter += 1;
    const headers = new Headers(opts.headers ?? {});
    let body: string | undefined = opts.raw;
    if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }
    const server = { requestIP: () => ({ address: opts.ip ?? `10.0.0.${(counter % 200) + 1}` }) };
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = body;
    return handler(new Request(`https://gateway.test${path}`, init), server);
  };
  const harness: Harness = {
    ctx,
    config,
    provider,
    backend,
    call,
    /** Metoda wykonuje żądanie i zwraca stan, treść JSON oraz nagłówki odpowiedzi. */
    async json(method, path, opts) {
      const response = await call(method, path, opts);
      const text = await response.text();
      return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {}, headers: response.headers };
    },
    /** Metoda zakłada użytkownika w bazie testowej z hasłem i planem domyślnym. */
    async createUser(email, opts = {}) {
      return ctx.stores.users.create({ email, name: email.split("@")[0] ?? email, passwordHash: await hashPassword(opts.password ?? "correct-horse-1", config.security), plan: opts.plan ?? config.registration.defaultPlan, isAdmin: opts.admin === true });
    },
    /** Metoda loguje użytkownika przez przebieg logowania urządzenia i zwraca tokeny. */
    async login(email) {
      const started = await harness.json("POST", "/v1/auth/device", { body: { client_name: "test" } });
      const user = await ctx.stores.users.byEmail(email);
      await ctx.auth.decideDevice(String(started.body["user_code"]), user as User, true, "127.0.0.1");
      const polled = await harness.json("POST", "/v1/auth/token", { body: { device_code: started.body["device_code"] } });
      return { access: String(polled.body["access_token"]), refresh: String(polled.body["refresh_token"]) };
    },
    close: () => ctx.close(),
  };
  return harness;
}

/** Funkcja buduje konfigurację testową z kluczem głównym i wartościami domyślnymi modułu konfiguracji; `env` dopisuje zmienne. */
function testConfig(env: Record<string, string> = {}): GatewayConfig {
  return loadConfig({ DANACO_API_GATEWAY_MASTER_KEY: MASTER_KEY, ...env });
}

/** Funkcja buduje ustawienia puli kont z wartości domyślnych konfiguracji; `overrides` zastępuje wybrane pola. */
function testPoolSettings(overrides: Partial<PoolSettings> = {}): PoolSettings {
  const provider = testConfig().provider;
  return {
    balanceInflightWeight: provider.balanceInflightWeight,
    mainSessionReserveThreshold: provider.mainSessionReserveThreshold,
    mainSessionReserveMaxShare: provider.mainSessionReserveMaxShare,
    mainSessionIdleSeconds: provider.mainSessionIdleSeconds,
    mainSessionMaxPins: provider.mainSessionMaxPins,
    replaceStatusCodes: provider.replaceStatusCodes,
    unknownResetInitialSeconds: provider.unknownResetInitialSeconds,
    unknownResetMaxSeconds: provider.unknownResetMaxSeconds,
    exclusionMaxSeconds: provider.exclusionMaxSeconds,
    sessionScanBytes: provider.sessionScanBytes,
    ...overrides,
  };
}

/** Funkcja buduje parametry wyznaczania blokady z wartości domyślnych konfiguracji; `overrides` zastępuje wybrane pola. */
function testExclusionOptions(overrides: Partial<ExclusionOptions> = {}): ExclusionOptions {
  const provider = testConfig().provider;
  return {
    replaceCodes: provider.replaceStatusCodes,
    unknownInitialSeconds: provider.unknownResetInitialSeconds,
    unknownMaxSeconds: provider.unknownResetMaxSeconds,
    maxSeconds: provider.exclusionMaxSeconds,
    ...overrides,
  };
}

export { MASTER_KEY, createHarness, fake, messageJson, messageStream, testConfig, testExclusionOptions, testPoolSettings };
export type { Fake, Harness, Recorded };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
