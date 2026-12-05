// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/routing.test.ts
// Responsibility:   Tests of routing to backend services.
// Dependencies:     ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera testy integracyjne trasowania do usług zaplecza: sprawdzanie tokenu, nagłówki
// tożsamości i klucz usługi, usuwanie nagłówków podszywających się pod tożsamość, przekazywanie
// treści i strumieni w obu kierunkach, błędy zaplecza oraz odpowiedź 503 bez skonfigurowanego zaplecza.

import { afterEach, describe, expect, test } from "bun:test";
import { createHarness } from "./helpers.ts";
import type { Harness } from "./helpers.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

/** Funkcja buduje bramę testową z jednym użytkownikiem i zwraca jego token dostępu. */
async function setup(env: Record<string, string> = {}, options: { backends?: boolean } = {}): Promise<{ token: string; userId: string }> {
  h = await createHarness(env, options);
  const user = await h.createUser("ala@example.com", { plan: "standard" });
  return { token: (await h.login("ala@example.com")).access, userId: user.id };
}

describe("trasowanie do zaplecza", () => {
  test("żądanie jest przekazane z kluczem usługi i nagłówkami tożsamości, bez tokenu użytkownika", async () => {
    const { token, userId } = await setup();
    const response = await h.json("POST", "/v1/code/mcp?x=1", { headers: { authorization: `Bearer ${token}`, "x-trace": "abc", "x-danaco-user-id": "podszywanie", "x-forwarded-for": "6.6.6.6", cookie: "a=b" }, body: { jsonrpc: "2.0", method: "ping" } });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
    const call = h.backend.calls[0]!;
    expect(call.url).toBe("http://mcp.test/v1/code/mcp?x=1");
    expect(call.method).toBe("POST");
    expect(call.headers.get("authorization")).toBe("Bearer mcp-secret");
    expect(call.headers.get("x-danaco-user-id")).toBe(userId);
    expect(call.headers.get("x-danaco-user-email")).toBe("ala@example.com");
    expect(call.headers.get("x-danaco-user-plan")).toBe("standard");
    expect(call.headers.get("x-danaco-scopes")).toBe("models code");
    expect(call.headers.get("x-danaco-request-id")).toBeTruthy();
    expect(call.headers.get("x-forwarded-for")).toMatch(/^10\.0\.0\./);
    expect(call.headers.get("x-trace")).toBe("abc");
    expect(call.headers.get("cookie")).toBeNull();
    expect(JSON.parse(call.body)).toEqual({ jsonrpc: "2.0", method: "ping" });
    expect(response.headers.get("x-danaco-request-id")).toBe(call.headers.get("x-danaco-request-id"));
  });

  test("każda ścieżka z umowy trafia do właściwego zaplecza", async () => {
    const { token } = await setup({
      DANACO_API_GATEWAY_BACKEND_ENVIRONMENTS_URL: "http://env.test",
      DANACO_API_GATEWAY_BACKEND_SESSIONS_URL: "http://sessions.test",
      DANACO_API_GATEWAY_BACKEND_RUNNERS_URL: "http://runners.test",
      DANACO_API_GATEWAY_BACKEND_CHANNELS_URL: "http://channels.test",
      DANACO_API_GATEWAY_BACKEND_MARKETPLACE_URL: "http://market.test",
    });
    const paths: Array<[string, string]> = [
      ["/v1/code/mcp", "http://mcp.test"],
      ["/v1/code/files/dir/a.txt", "http://mcp.test"],
      ["/v1/code/components/danaco/1.0.0", "http://components.test"],
      ["/v1/code/environments", "http://env.test"],
      ["/v1/code/sessions/abc", "http://sessions.test"],
      ["/v1/code/runners", "http://runners.test"],
      ["/v1/code/channels", "http://channels.test"],
      ["/v1/code/marketplace/plugins", "http://market.test"],
    ];
    for (const [path] of paths) expect((await h.call("GET", path, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect(h.backend.calls.map((call) => call.url)).toEqual(paths.map(([path, base]) => base + path));
  });

  test("metoda, treść binarna i kody stanu zaplecza są przekazywane bez zmian", async () => {
    const { token } = await setup();
    h.backend.respond = (call) => new Response(call.method === "DELETE" ? null : new Uint8Array([1, 2, 3, 250]), { status: call.method === "DELETE" ? 204 : 201, headers: { "content-type": "application/octet-stream", "x-backend": "tak" } });
    const put = await h.call("PUT", "/v1/code/files/a.bin", { headers: { authorization: `Bearer ${token}` }, raw: "bajty" });
    expect(put.status).toBe(201);
    expect(new Uint8Array(await put.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 250]));
    expect(put.headers.get("x-backend")).toBe("tak");
    expect(h.backend.calls[0]?.body).toBe("bajty");
    expect((await h.call("DELETE", "/v1/code/files/a.bin", { headers: { authorization: `Bearer ${token}` } })).status).toBe(204);
  });

  test("strumień z zaplecza jest przekazywany we fragmentach", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_BACKEND_CHANNELS_URL: "http://channels.test" });
    const encoder = new TextEncoder();
    h.backend.respond = () => {
      let index = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          /** Metoda czeka krótko i przekazuje kolejne fragmenty odpowiedzi zaplecza. */
          async pull(controller) {
            if (index >= 3) return controller.close();
            await Bun.sleep(10);
            controller.enqueue(encoder.encode(`data: ${index++}\n\n`));
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const response = await h.call("GET", "/v1/code/channels", { headers: { authorization: `Bearer ${token}` } });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: 0\n\n");
    let rest = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += new TextDecoder().decode(chunk.value);
    }
    expect(rest).toBe("data: 1\n\ndata: 2\n\n");
  });

  test("brak zaplecza daje 503 z kodem service_unavailable i nazwą usługi", async () => {
    const { token } = await setup();
    const response = await h.json("GET", "/v1/code/sessions", { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(503);
    expect(response.body["code"]).toBe("service_unavailable");
    expect(response.body["service"]).toBe("sessions");
    expect((response.body["error"] as Record<string, unknown>)["code"]).toBe("service_unavailable");
    expect(h.backend.calls).toHaveLength(0);
    const none = await createHarness({}, { backends: false });
    await none.createUser("ola@example.com");
    const olaToken = (await none.login("ola@example.com")).access;
    const missing = await none.json("POST", "/v1/code/mcp", { headers: { authorization: `Bearer ${olaToken}` }, body: {} });
    expect(missing.status).toBe(503);
    expect(missing.body["service"]).toBe("mcp");
    await none.close();
  });

  test("żądanie bez ważnego tokenu nie dociera do zaplecza", async () => {
    await setup();
    expect((await h.json("GET", "/v1/code/mcp")).status).toBe(401);
    expect((await h.json("GET", "/v1/code/mcp", { headers: { authorization: "Bearer dnc_at_zly" } })).status).toBe(401);
    expect((await h.json("GET", "/v1/code/sessions")).status).toBe(401);
    expect(h.backend.calls).toHaveLength(0);
  });

  test("token bez zakresu code jest odrzucany, a ścieżka spoza umowy daje 404", async () => {
    const { token } = await setup();
    await h.ctx.db.run("UPDATE tokens SET scopes = 'models' WHERE kind = 'access'");
    expect((await h.json("GET", "/v1/code/mcp", { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
    const other = await h.login("ala@example.com");
    expect((await h.json("GET", "/v1/code/nieznana", { headers: { authorization: `Bearer ${other.access}` } })).status).toBe(404);
  });

  test("niedostępne zaplecze daje 502 z nazwą usługi", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_BACKEND_MCP_TIMEOUT_SECONDS: "1" });
    h.backend.respond = () => {
      throw new Error("ECONNREFUSED");
    };
    const down = await h.json("GET", "/v1/code/mcp", { headers: { authorization: `Bearer ${token}` } });
    expect(down.status).toBe(502);
    expect(down.body["code"]).toBe("backend_unreachable");
    expect(down.body["service"]).toBe("mcp");
  });

  test("token długoterminowy działa w trasowaniu do zaplecza", async () => {
    const { token } = await setup();
    const issued = await h.json("POST", "/v1/auth/long-lived-tokens", { headers: { authorization: `Bearer ${token}` }, body: { name: "ci" } });
    const response = await h.json("GET", "/v1/code/components/x", { headers: { authorization: `Bearer ${issued.body["token"]}` } });
    expect(response.status).toBe(200);
    expect(h.backend.calls[0]?.headers.get("x-danaco-user-email")).toBe("ala@example.com");
  });
});

describe("pozostałe punkty", () => {
  test("punkty zdrowia działają bez uwierzytelnienia", async () => {
    await setup();
    expect((await h.json("GET", "/healthz")).body).toEqual({ status: "ok" });
    expect((await h.json("GET", "/readyz")).body).toEqual({ status: "ready" });
  });

  test("nieznana ścieżka daje 404 w jednolitej kopercie błędu, a odpowiedzi niosą nagłówki bezpieczeństwa", async () => {
    await setup();
    const response = await h.json("GET", "/v1/nieznane");
    expect(response.status).toBe(404);
    expect(response.body["code"]).toBe("not_found");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("strict-transport-security")).toContain("max-age");
  });

  test("adres z nagłówka X-Forwarded-For jest używany tylko po włączeniu zaufania do serwera proxy", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_TRUST_PROXY_HEADERS: "true" });
    await h.call("GET", "/v1/code/mcp", { headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "198.51.100.7, 10.0.0.1" } });
    expect(h.backend.calls[0]?.headers.get("x-forwarded-for")).toBe("198.51.100.7");
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
