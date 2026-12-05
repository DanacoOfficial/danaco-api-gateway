// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/app.ts
// Responsibility:   HTTP handler of the gateway: routing of /v1 endpoints, health endpoints, security headers and uniform errors.
// Dependencies:     ./auth.ts, ./context.ts, ./routes/backends.ts, ./routes/messages.ts, ./util.ts, ./web/pages.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera główny program obsługi HTTP bramy. Program rozdziela żądania na punkty umowy
// interfejsu danaco-code (`/v1/auth/*`, `/v1/messages`, `/v1/models`, `/v1/code/*`), punkty zdrowia
// oraz strony przeglądarkowe. Moduł dodaje nagłówki bezpieczeństwa, ogranicza częstotliwość żądań
// nieuwierzytelnionych, mierzy czas żądań i zamienia błędy na jednolite odpowiedzi JSON.

import type { Principal } from "./auth.ts";
import type { AppContext } from "./context.ts";
import { routeToBackend, serviceFor } from "./routes/backends.ts";
import { handleMessages, handleModels } from "./routes/messages.ts";
import { createWebHandler } from "./web/pages.ts";
import { GatewayError, errorResponse, jsonResponse, readLimited } from "./util.ts";

/** Interfejs opisuje minimalny kontrakt serwera potrzebny do ustalenia adresu klienta. */
interface ServerLike {
  requestIP(request: Request): { address: string } | null;
}

/** Funkcja ustala adres klienta; nagłówek `X-Forwarded-For` jest brany pod uwagę wyłącznie przy włączonym zaufaniu do serwera proxy. */
function clientIp(ctx: AppContext, request: Request, server?: ServerLike): string {
  if (ctx.config.server.trustProxyHeaders) {
    const forwarded = request.headers.get("x-forwarded-for");
    const first = forwarded?.split(",")[0]?.trim();
    if (first) return first;
  }
  return server?.requestIP(request)?.address ?? "";
}

/** Funkcja ustala adres źródłowy bramy widoczny dla klienta: adres publiczny z konfiguracji albo adres z żądania. */
function originOf(ctx: AppContext, request: Request): string {
  if (ctx.config.server.publicUrl) return ctx.config.server.publicUrl;
  const url = new URL(request.url);
  if (ctx.config.server.trustProxyHeaders) {
    const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
    const host = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
    return `${proto === "https" || proto === "http" ? proto : url.protocol.replace(":", "")}://${host || url.host}`;
  }
  return url.origin;
}

/** Funkcja czyta treść żądania jako obiekt JSON albo formularz; treść większa niż `limit` bajtów daje błąd 413. */
async function readJson(request: Request, limit: number): Promise<Record<string, unknown>> {
  const type = request.headers.get("content-type") ?? "";
  const bytes = await readLimited(request, limit);
  if (bytes === undefined) throw new GatewayError(413, "payload_too_large", "Treść żądania jest zbyt duża");
  const text = new TextDecoder().decode(bytes);
  if (text.trim() === "") return {};
  if (type.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(text));
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Treść nie jest poprawnym dokumentem JSON, więc zgłaszany jest błąd żądania.
  }
  throw new GatewayError(400, "invalid_request", "Treść żądania musi być obiektem JSON");
}

/** Funkcja zapisuje czas w sekundach epoki w formacie ISO 8601. */
function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

/** Funkcja zwraca token z nagłówka `Authorization: Bearer` albo `undefined`. */
function bearer(request: Request): string | undefined {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1];
}

/** Funkcja uwierzytelnia żądanie tokenem Bearer i zgłasza błąd 401 z nagłówkiem `www-authenticate`, gdy token jest nieważny. */
async function requirePrincipal(ctx: AppContext, request: Request): Promise<Principal> {
  const token = bearer(request);
  const principal = token ? await ctx.auth.authenticate(token) : undefined;
  if (!principal) throw new GatewayError(401, "invalid_token", "Wymagany jest ważny token Bearer", {}, { "www-authenticate": 'Bearer realm="danaco-api-gateway", error="invalid_token"' });
  return principal;
}

/** Funkcja buduje odpowiedź błędu w kształcie OAuth: pola `error` i `error_description`. */
function oauthError(status: number, error: string, description: string, headers: Record<string, string> = {}): Response {
  return jsonResponse(status, { error, error_description: description }, headers);
}

/** Funkcja ogranicza częstotliwość żądań nieuwierzytelnionych z jednego adresu i zgłasza błąd 429 z nagłówkiem `retry-after`. */
function throttle(ctx: AppContext, ip: string, bucket: string): void {
  const wait = ctx.anonymousLimiter.hit(`${bucket}:${ip}`);
  if (wait > 0) throw new GatewayError(429, "rate_limited", "Zbyt wiele żądań. Spróbuj ponownie później.", { retry_after: wait }, { "retry-after": String(wait) });
}

/** Funkcja obsługuje punkty `/v1/auth/*`: logowanie urządzenia, odnawianie, wylogowanie, dane użytkownika i tokeny długoterminowe. */
async function authRoutes(ctx: AppContext, request: Request, path: string, ip: string): Promise<Response | undefined> {
  if (path === "/v1/auth/device" && request.method === "POST") {
    throttle(ctx, ip, "device");
    const body = await readJson(request, ctx.config.server.jsonBodyMaxBytes);
    return jsonResponse(200, await ctx.auth.startDevice(originOf(ctx, request), typeof body["client_name"] === "string" ? body["client_name"] : ""));
  }
  if (path === "/v1/auth/token" && request.method === "POST") {
    const body = await readJson(request, ctx.config.server.jsonBodyMaxBytes);
    const deviceCode = body["device_code"];
    if (typeof deviceCode !== "string" || deviceCode === "") return oauthError(400, "invalid_request", "Brak pola device_code");
    const result = await ctx.auth.pollDevice(deviceCode);
    return result.ok ? jsonResponse(200, result.tokens) : jsonResponse(400, { error: result.error });
  }
  if (path === "/v1/auth/refresh" && request.method === "POST") {
    throttle(ctx, ip, "refresh");
    const body = await readJson(request, ctx.config.server.jsonBodyMaxBytes);
    const token = body["refresh_token"];
    if (typeof token !== "string" || token === "") return oauthError(400, "invalid_request", "Brak pola refresh_token");
    try {
      return jsonResponse(200, await ctx.auth.refresh(token));
    } catch (error) {
      if (error instanceof GatewayError && error.status === 401) return oauthError(401, "invalid_grant", error.message);
      throw error;
    }
  }
  if (path === "/v1/auth/logout" && request.method === "POST") {
    const principal = await requirePrincipal(ctx, request);
    const body = await readJson(request, ctx.config.server.jsonBodyMaxBytes);
    const token = bearer(request) ?? "";
    await ctx.auth.logout(token, ip);
    if (typeof body["refresh_token"] === "string") await ctx.auth.logout(body["refresh_token"], ip);
    ctx.log.info("logout", { user_id: principal.user.id });
    return jsonResponse(200, { ok: true });
  }
  if (path === "/v1/auth/me" && request.method === "GET") {
    const { user } = await requirePrincipal(ctx, request);
    return jsonResponse(200, { id: user.id, email: user.email, name: user.name, plan: user.plan });
  }
  if (path === "/v1/auth/long-lived-tokens" && request.method === "POST") {
    const principal = await requirePrincipal(ctx, request);
    const body = await readJson(request, ctx.config.server.jsonBodyMaxBytes);
    const days = Number(body["expires_in_days"] ?? 0);
    const issued = await ctx.auth.createLongLived(principal, typeof body["name"] === "string" ? body["name"] : "", Number.isFinite(days) && days > 0 ? Math.min(days, ctx.config.tokens.longLivedMaxDays) : 0, ip);
    return jsonResponse(200, { token: issued.token, id: issued.record.id, name: issued.record.name, created_at: iso(issued.record.createdAt), expires_at: issued.record.expiresAt > 0 ? iso(issued.record.expiresAt) : null });
  }
  if (path === "/v1/auth/long-lived-tokens" && request.method === "GET") {
    const { user } = await requirePrincipal(ctx, request);
    const tokens = await ctx.auth.listLongLived(user);
    return jsonResponse(200, {
      tokens: tokens.map((token) => ({ id: token.id, name: token.name, created_at: iso(token.createdAt), last_used_at: token.lastUsedAt > 0 ? iso(token.lastUsedAt) : null, expires_at: token.expiresAt > 0 ? iso(token.expiresAt) : null })),
    });
  }
  const longMatch = /^\/v1\/auth\/long-lived-tokens\/([A-Za-z0-9-]{1,64})$/.exec(path);
  if (longMatch && request.method === "DELETE") {
    const { user } = await requirePrincipal(ctx, request);
    await ctx.auth.revokeLongLived(user, longMatch[1] ?? "", ip);
    return jsonResponse(200, { ok: true });
  }
  if (path === "/v1/auth/introspect" && request.method === "POST") {
    throttle(ctx, ip, "introspect");
    await ctx.auth.requireServiceKey(bearer(request) ?? request.headers.get("x-service-key") ?? undefined);
    const body = await readJson(request, ctx.config.server.jsonBodyMaxBytes);
    const token = body["token"];
    if (typeof token !== "string" || token === "") throw new GatewayError(400, "invalid_request", "Brak pola token");
    return jsonResponse(200, await ctx.auth.introspect(token));
  }
  return undefined;
}

/** Funkcja obsługuje punkty `/v1/*` poza uwierzytelnianiem: modele, introspekcję i trasowanie do zaplecz. */
async function apiRoutes(ctx: AppContext, request: Request, url: URL, ip: string): Promise<Response> {
  const path = url.pathname;
  const auth = await authRoutes(ctx, request, path, ip);
  if (auth) return auth;
  if (path === "/v1/messages" && request.method === "POST") return handleMessages(ctx, request, await requirePrincipal(ctx, request));
  if (path === "/v1/models" && request.method === "GET") return handleModels(ctx, request, await requirePrincipal(ctx, request));
  if (path.startsWith("/v1/code/") && /%2f|%5c|%2e/i.test(path)) throw new GatewayError(404, "not_found", "Nie znaleziono zasobu");
  if (serviceFor(path)) return routeToBackend(ctx, request, await requirePrincipal(ctx, request), ip);
  throw new GatewayError(404, "not_found", "Nie znaleziono zasobu");
}

/** Funkcja dodaje do odpowiedzi nagłówki bezpieczeństwa, a dla stron HTML także politykę treści i HSTS przy włączonym TLS. */
function withSecurityHeaders(ctx: AppContext, response: Response, html: boolean): Response {
  const headers = new Headers(response.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  if (html) {
    headers.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    headers.set("x-frame-options", "DENY");
  }
  if (ctx.config.server.publicUrl.startsWith("https://") || ctx.config.server.tlsCertFile !== "") headers.set("strict-transport-security", `max-age=${ctx.config.server.hstsMaxAgeSeconds}`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Funkcja tworzy program obsługi żądań HTTP bramy gotowy do podania serwerowi. */
function createHandler(ctx: AppContext): (request: Request, server?: ServerLike) => Promise<Response> {
  const web = createWebHandler(ctx, originOf);
  return async (request, server) => {
    const started = performance.now();
    const url = new URL(request.url);
    const ip = clientIp(ctx, request, server);
    let response: Response;
    try {
      if (url.pathname === "/healthz") response = jsonResponse(200, { status: "ok" });
      else if (url.pathname === "/readyz") {
        try {
          await ctx.db.get("SELECT 1 AS ok");
          response = jsonResponse(200, { status: "ready" });
        } catch {
          response = jsonResponse(503, { status: "not_ready" });
        }
      } else if (url.pathname.startsWith("/v1/")) response = await apiRoutes(ctx, request, url, ip);
      else response = (await web(request, url, ip)) ?? jsonResponse(404, { error: { type: "not_found", code: "not_found", message: "Nie znaleziono zasobu" }, code: "not_found" });
    } catch (error) {
      if (error instanceof GatewayError) response = errorResponse(error);
      else {
        ctx.log.error("request_failed", { method: request.method, path: url.pathname, error: (error as Error).message });
        response = errorResponse(new GatewayError(500, "internal_error", "Wystąpił błąd wewnętrzny bramy"));
      }
    }
    const html = (response.headers.get("content-type") ?? "").startsWith("text/html");
    const finished = withSecurityHeaders(ctx, response, html);
    if (url.pathname !== "/healthz" && url.pathname !== "/readyz") ctx.log.info("http_request", { method: request.method, path: url.pathname, status: finished.status, duration_ms: Math.round(performance.now() - started), ip });
    return finished;
  };
}

export { clientIp, createHandler, originOf };
export type { ServerLike };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
