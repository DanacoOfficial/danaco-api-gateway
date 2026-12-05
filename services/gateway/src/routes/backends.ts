// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/routes/backends.ts
// Responsibility:   Routing of requests to backend services with the user identity.
// Dependencies:     ../auth.ts, ../config.ts, ../context.ts, ../models/headers.ts, ../util.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł trasuje żądania `/v1/code/*` do usług zaplecza. Adresy zaplecza pochodzą wyłącznie z
// konfiguracji bramy. Brama sprawdza token wywołującego, usuwa z żądania nagłówki tożsamości
// przysłane przez klienta, dodaje własne nagłówki tożsamości użytkownika oraz klucz usługi i przekazuje
// żądanie wraz z treścią w obu kierunkach bez buforowania, dzięki czemu strumienie działają bez zmian.

import type { Principal } from "../auth.ts";
import type { ServiceName } from "../config.ts";
import type { AppContext } from "../context.ts";
import { REMOVED_FROM_REQUEST, CONNECTION_HEADERS } from "../models/headers.ts";
import { GatewayError } from "../util.ts";

/** Stała wiąże przedrostki ścieżek z nazwami usług zaplecza zgodnie z umową interfejsu. */
const ROUTES: ReadonlyArray<[prefix: string, service: ServiceName]> = [
  ["/v1/code/mcp", "mcp"],
  ["/v1/code/files", "mcp"],
  ["/v1/code/components", "components"],
  ["/v1/code/environments", "environments"],
  ["/v1/code/sessions", "sessions"],
  ["/v1/code/runners", "runners"],
  ["/v1/code/channels", "channels"],
  ["/v1/code/marketplace", "marketplace"],
];

/** Funkcja zwraca nazwę usługi dla ścieżki albo `undefined`, gdy ścieżka nie należy do żadnego zaplecza; przedrostek musi kończyć się na granicy segmentu. */
function serviceFor(pathname: string): ServiceName | undefined {
  for (const [prefix, service] of ROUTES) if (pathname === prefix || pathname.startsWith(prefix + "/")) return service;
  return undefined;
}

/** Funkcja buduje nagłówki żądania do zaplecza: bez uwierzytelnienia klienta i bez nagłówków tożsamości, z tożsamością ustaloną przez bramę. */
function backendHeaders(incoming: Headers, principal: Principal, key: string, requestId: string, ip: string): Headers {
  const headers = new Headers();
  const listed = new Set((incoming.get("connection") ?? "").split(",").map((token) => token.trim().toLowerCase()));
  incoming.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (REMOVED_FROM_REQUEST.has(lower) || listed.has(lower) || lower.startsWith("x-danaco-") || lower === "x-forwarded-for" || lower === "x-real-ip") return;
    headers.append(name, value);
  });
  if (key) headers.set("authorization", `Bearer ${key}`);
  headers.set("x-danaco-user-id", principal.user.id);
  headers.set("x-danaco-user-email", principal.user.email);
  headers.set("x-danaco-user-plan", principal.user.plan);
  headers.set("x-danaco-scopes", principal.scopes.join(" "));
  headers.set("x-danaco-request-id", requestId);
  if (ip) headers.set("x-forwarded-for", ip);
  return headers;
}

/** Funkcja buduje odpowiedź 503 z kodem `service_unavailable` i nazwą usługi, gdy zaplecze nie jest skonfigurowane. */
function unavailable(service: ServiceName): GatewayError {
  return new GatewayError(503, "service_unavailable", `Usługa ${service} nie jest skonfigurowana w bramie`, { service });
}

/** Funkcja przekazuje żądanie do zaplecza odpowiadającego ścieżce i zwraca jego odpowiedź jako strumień. */
async function routeToBackend(ctx: AppContext, request: Request, principal: Principal, ip: string): Promise<Response> {
  const url = new URL(request.url);
  const service = serviceFor(url.pathname);
  if (!service) throw new GatewayError(404, "not_found", "Nie znaleziono zasobu");
  ctx.auth.requireScope(principal, "code");
  const backend = ctx.config.backends[service];
  if (!backend) throw unavailable(service);
  const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("Backend timeout", "TimeoutError")), backend.timeoutSeconds * 1000);
  const signal = AbortSignal.any([controller.signal, request.signal]);
  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
  const init: RequestInit & { duplex?: "half" } = { method: request.method, headers: backendHeaders(request.headers, principal, backend.key, requestId, ip), signal, redirect: "manual" };
  if (hasBody) {
    init.body = request.body as unknown as RequestInit["body"];
    init.duplex = "half";
  }
  let response: Response;
  try {
    response = await ctx.backendFetch(backend.url + url.pathname + url.search, init);
  } catch (error) {
    clearTimeout(timer);
    const timedOut = controller.signal.aborted;
    ctx.log.warn("backend_unreachable", { service, error: (error as Error).message, timed_out: timedOut });
    throw new GatewayError(timedOut ? 504 : 502, timedOut ? "backend_timeout" : "backend_unreachable", `Usługa ${service} nie odpowiada`, { service });
  }
  clearTimeout(timer);
  const headers = new Headers();
  response.headers.forEach((value, name) => {
    if (!CONNECTION_HEADERS.has(name.toLowerCase()) && name.toLowerCase() !== "content-length") headers.append(name, value);
  });
  headers.set("x-danaco-request-id", requestId);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export { ROUTES, routeToBackend, serviceFor };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
