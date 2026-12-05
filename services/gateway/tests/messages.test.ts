// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/messages.test.ts
// Responsibility:   Integration tests of model brokering with a fake provider.
// Dependencies:     ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera testy integracyjne pośrednictwa modeli z podstawionym dostawcą: przekazanie żądania
// z tokenem konta dostawcy, odpowiedzi zwykłe i strumieniowe, rotację i blokady kont, ponawianie po
// odrzuceniu, odnowienie tokenu OAuth, aliasy modeli, licznik zużycia oraz limity planu użytkownika.

import { afterEach, describe, expect, test } from "bun:test";
import { createHarness, messageJson, messageStream } from "./helpers.ts";
import type { Harness } from "./helpers.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const body = { model: "claude-test", max_tokens: 16, messages: [{ role: "user", content: "Cześć" }] };

/** Funkcja buduje bramę testową z jednym użytkownikiem i zwraca jego token dostępu i identyfikator. */
async function setup(env: Record<string, string> = {}, options: { account?: boolean } = {}): Promise<{ token: string; userId: string }> {
  h = await createHarness(env, options);
  const user = await h.createUser("ala@example.com");
  return { token: (await h.login("ala@example.com")).access, userId: user.id };
}

describe("POST /v1/messages", () => {
  test("żądanie trafia do dostawcy z kluczem konta, bez tokenu użytkownika i nagłówków wewnętrznych", async () => {
    const { token } = await setup();
    const response = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}`, "x-danaco-role": "main", "anthropic-beta": "tools-2024" }, body });
    expect(response.status).toBe(200);
    expect(response.body["type"]).toBe("message");
    expect(h.provider.calls).toHaveLength(1);
    const call = h.provider.calls[0]!;
    expect(call.url).toBe("http://provider.test/v1/messages");
    expect(call.headers.get("x-api-key")).toBe("sk-ant-test-one");
    expect(call.headers.get("authorization")).toBeNull();
    expect(call.headers.get("x-danaco-role")).toBeNull();
    expect(call.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(call.headers.get("anthropic-beta")).toBe("tools-2024");
    expect(JSON.parse(call.body)).toEqual(body);
    expect(response.headers.get("anthropic-ratelimit-unified-5h-utilization")).toBeNull();
  });

  test("odpowiedź strumieniowa SSE jest przekazywana w całości, a zużycie jest liczone z jej zdarzeń", async () => {
    const { token, userId } = await setup();
    h.provider.respond = () => messageStream();
    const response = await h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body: { ...body, stream: true } });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const text = await response.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain("cześć");
    expect(text).toContain("event: message_stop");
    await Bun.sleep(30);
    const rows = await h.ctx.stores.usage.rows({ userId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ account: "account-1", model: "claude-test", requests: 1, inputTokens: 5, outputTokens: 9 });
    expect(h.ctx.pool.snapshot().inflight).toEqual({});
  });

  test("zużycie zwykłej odpowiedzi jest zapisywane na użytkownika, konto i model", async () => {
    const { token, userId } = await setup();
    for (let index = 0; index < 3; index += 1) await h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body }).then((r) => r.text());
    await Bun.sleep(30);
    const rows = await h.ctx.stores.usage.rows({ userId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ requests: 3, inputTokens: 33, outputTokens: 21, unknownRequests: 0 });
    expect(await h.ctx.meter.totalsFor(userId)).toEqual({ day: 54, month: 54 });
  });

  test("żądanie bez tokenu, z błędnym tokenem albo bez zakresu models jest odrzucane", async () => {
    await setup();
    const none = await h.json("POST", "/v1/messages", { body });
    expect(none.status).toBe(401);
    expect(h.provider.calls).toHaveLength(0);
    const bad = await h.json("POST", "/v1/messages", { headers: { authorization: "Bearer dnc_at_nieznany" }, body });
    expect(bad.status).toBe(401);
    expect(bad.body["type"]).toBe("error");
    const token = (await h.login("ala@example.com")).access;
    await h.ctx.db.run("UPDATE tokens SET scopes = 'code' WHERE kind = 'access'");
    h.ctx.auth.invalidateCache();
    const scoped = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect(scoped.status).toBe(403);
    expect(h.provider.calls).toHaveLength(0);
  });

  test("po odrzuceniu 429 przez konto brama przechodzi na kolejne konto i blokuje pierwsze", async () => {
    const { token } = await setup();
    await h.ctx.registry.add({ name: "account-2", kind: "apiKey", credential: { apiKey: "sk-ant-test-two" } });
    h.provider.respond = (call) =>
      call.headers.get("x-api-key") === "sk-ant-test-one"
        ? new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "300" } })
        : messageJson();
    const response = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect(response.status).toBe(200);
    expect(h.provider.calls.map((call) => call.headers.get("x-api-key"))).toEqual(["sk-ant-test-one", "sk-ant-test-two"]);
    expect(h.ctx.pool.excluded("account-1", "claude-test")).toBe(true);
    const next = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect(next.status).toBe(200);
    expect(h.provider.calls.map((call) => call.headers.get("x-api-key")).slice(2)).toEqual(["sk-ant-test-two"]);
  });

  test("odpowiedź 401 blokuje konto bezterminowo i zapisuje stan w bazie danych", async () => {
    const { token } = await setup();
    await h.ctx.registry.add({ name: "account-2", kind: "apiKey", credential: { apiKey: "sk-ant-test-two" } });
    h.provider.respond = (call) => (call.headers.get("x-api-key") === "sk-ant-test-one" ? new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad" } }), { status: 401 }) : messageJson());
    expect((await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body })).status).toBe(200);
    expect(h.ctx.pool.snapshot().exclusions[0]).toMatchObject({ account: "account-1", kind: "replace", until: null });
    const accounts = await h.ctx.stores.providers.list();
    expect(accounts.find((account) => account.name === "account-1")?.status).toBe("replace");
    await h.ctx.registry.load();
    expect(h.ctx.pool.excluded("account-1", "claude-test")).toBe(true);
    await h.ctx.registry.clearExclusions("account-1");
    expect(h.ctx.pool.excluded("account-1", "claude-test")).toBe(false);
  });

  test("gdy wszystkie konta osiągnęły limit, odpowiedź 429 niesie czas ponowienia", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_ROTATION_MAX_SECONDS: "1" });
    h.provider.respond = () => new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }), { status: 429, headers: { "retry-after": "600" } });
    const response = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect(response.status).toBe(429);
    expect(response.body["type"]).toBe("error");
    expect((response.body["error"] as Record<string, unknown>)["type"]).toBe("rate_limit_error");
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(500);
  });

  test("brak skonfigurowanych kont dostawcy daje 503, a brak użytecznych kont 503 z nagłówkiem Retry-After", async () => {
    const { token } = await setup({}, { account: false });
    const empty = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect(empty.status).toBe(503);
    expect((empty.body["error"] as Record<string, unknown>)["type"]).toBe("api_error");
    await h.ctx.registry.add({ name: "account-1", kind: "apiKey", credential: { apiKey: "sk-ant-x" } });
    h.provider.respond = () => new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad" } }), { status: 401 });
    const rejected = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect(rejected.status).toBe(503);
    expect((rejected.body["error"] as Record<string, unknown>)["type"]).toBe("overloaded_error");
    expect(rejected.headers.get("retry-after")).toBe("3600");
  });

  test("błędy 400 i 5xx dostawcy są przekazywane bez blokowania konta", async () => {
    const { token } = await setup();
    h.provider.respond = () => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "zły model" } }), { status: 400, headers: { "content-type": "application/json" } });
    const response = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect(response.status).toBe(400);
    expect(h.ctx.pool.snapshot().exclusions).toEqual([]);
    h.provider.respond = () => new Response("{}", { status: 529 });
    expect((await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body })).status).toBe(529);
    expect(h.ctx.pool.snapshot().exclusions).toEqual([]);
  });

  test("token OAuth konta jest odnawiany przed użyciem, a po 401 ponawiany raz po odnowieniu", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_PROVIDER_OAUTH_TOKEN_URL: "http://oauth.test/token", DANACO_API_GATEWAY_PROVIDER_OAUTH_CLIENT_ID: "klient" }, { account: false });
    await h.ctx.registry.add({ name: "oauth-1", kind: "oauth", credential: { accessToken: "stary-token", refreshToken: "refresh-1", expiresAt: 1 } });
    let refreshes = 0;
    h.provider.respond = (call) => {
      if (call.url === "http://oauth.test/token") {
        refreshes += 1;
        expect(JSON.parse(call.body)).toMatchObject({ grant_type: "refresh_token", refresh_token: refreshes === 1 ? "refresh-1" : "refresh-2", client_id: "klient" });
        return new Response(JSON.stringify({ access_token: `nowy-${refreshes}`, refresh_token: `refresh-${refreshes + 1}`, expires_in: 3600 }), { status: 200 });
      }
      return call.headers.get("authorization") === "Bearer nowy-2" ? messageJson() : new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "expired" } }), { status: 401 });
    };
    const response = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect(response.status).toBe(200);
    expect(refreshes).toBe(2);
    const messages = h.provider.calls.filter((call) => call.url.endsWith("/v1/messages"));
    expect(messages.map((call) => call.headers.get("authorization"))).toEqual(["Bearer nowy-1", "Bearer nowy-2"]);
    const stored = await h.ctx.stores.providers.credential("oauth-1");
    expect(stored).toBeDefined();
    expect(stored).not.toContain("nowy-2");
    expect(JSON.parse(h.ctx.box.open(stored as string))).toMatchObject({ accessToken: "nowy-2", refreshToken: "refresh-3" });
  });

  test("poświadczenia kont dostawcy są w bazie danych zaszyfrowane", async () => {
    await setup();
    const stored = await h.ctx.stores.providers.credential("account-1");
    expect(stored).toBeDefined();
    expect(stored).not.toContain("sk-ant-test-one");
    expect(h.ctx.box.open(stored as string)).toContain("sk-ant-test-one");
  });

  test("alias modelu jest zamieniany w żądaniu i odwracany w odpowiedzi", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_MODEL_ALIAS_ENABLED: "true" });
    h.provider.respond = () => messageJson("claude-sonnet");
    const response = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body: { ...body, model: "danaco-sonnet" } });
    expect(JSON.parse(h.provider.calls[0]!.body)["model"]).toBe("claude-sonnet");
    expect(response.body["model"]).toBe("danaco-sonnet");
  });

  test("nieudane połączenie z dostawcą daje 502 w kształcie błędu interfejsu Messages", async () => {
    const { token } = await setup();
    h.provider.respond = () => {
      throw new Error("ECONNREFUSED");
    };
    const response = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect(response.status).toBe(502);
    expect(response.body["type"]).toBe("error");
    expect(h.ctx.pool.snapshot().inflight).toEqual({});
  });
});

describe("limity", () => {
  test("limit żądań na minutę z planu daje 429 z nagłówkiem Retry-After", async () => {
    const { token } = await setup();
    await h.ctx.stores.plans.save({ name: "standard", description: "", requestsPerMinute: 2, concurrentRequests: 8, dailyTokenLimit: 0, monthlyTokenLimit: 0, allowedModels: [] });
    const statuses: number[] = [];
    let retry = "";
    for (let index = 0; index < 4; index += 1) {
      const response = await h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
      await response.text();
      statuses.push(response.status);
      retry = response.headers.get("retry-after") ?? retry;
    }
    expect(statuses).toEqual([200, 200, 429, 429]);
    expect(Number(retry)).toBeGreaterThan(0);
    expect(h.provider.calls).toHaveLength(2);
  });

  test("limit miesięczny tokenów blokuje użytkownika po wyczerpaniu, a inny użytkownik nie jest dotknięty", async () => {
    const { token } = await setup();
    await h.createUser("ola@example.com");
    const ola = (await h.login("ola@example.com")).access;
    await h.ctx.stores.plans.save({ name: "standard", description: "", requestsPerMinute: 100, concurrentRequests: 8, dailyTokenLimit: 0, monthlyTokenLimit: 30, allowedModels: [] });
    const first = await h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    await first.text();
    await Bun.sleep(20);
    const second = await h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    await second.text();
    await Bun.sleep(20);
    const blocked = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect([first.status, second.status, blocked.status]).toEqual([200, 200, 429]);
    expect((blocked.body["error"] as Record<string, unknown>)["type"]).toBe("rate_limit_error");
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    const other = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${ola}` }, body });
    expect(other.status).toBe(200);
  });

  test("plan może ograniczyć dozwolone modele", async () => {
    const { token } = await setup();
    await h.ctx.stores.plans.save({ name: "standard", description: "", requestsPerMinute: 100, concurrentRequests: 8, dailyTokenLimit: 0, monthlyTokenLimit: 0, allowedModels: ["claude-ok"] });
    const denied = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect(denied.status).toBe(403);
    expect((denied.body["error"] as Record<string, unknown>)["type"]).toBe("permission_error");
    const allowed = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body: { ...body, model: "claude-ok" } });
    expect(allowed.status).toBe(200);
  });

  test("limit żądań równoległych jest zwalniany dopiero po zakończeniu strumienia", async () => {
    const { token } = await setup();
    await h.ctx.stores.plans.save({ name: "standard", description: "", requestsPerMinute: 100, concurrentRequests: 1, dailyTokenLimit: 0, monthlyTokenLimit: 0, allowedModels: [] });
    h.provider.respond = () => messageStream();
    const first = await h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body: { ...body, stream: true } });
    const blocked = await h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect(blocked.status).toBe(429);
    await first.text();
    h.provider.respond = () => messageJson();
    expect((await h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body })).status).toBe(200);
  });

  test("zbyt duża treść żądania jest odrzucana", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_MAX_BODY_BYTES: "2048" });
    const response = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body: { ...body, messages: [{ role: "user", content: "x".repeat(5000) }] } });
    expect(response.status).toBe(413);
  });
});

describe("GET /v1/models", () => {
  test("lista z konfiguracji jest zwracana w formacie interfejsu Messages", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_MODELS: "danaco-a,danaco-b" });
    const response = await h.json("GET", "/v1/models", { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    expect((response.body["data"] as Array<Record<string, unknown>>).map((model) => model["id"])).toEqual(["danaco-a", "danaco-b"]);
    expect(response.body["has_more"]).toBe(false);
    expect(h.provider.calls).toHaveLength(0);
  });

  test("bez listy w konfiguracji zapytanie trafia do dostawcy przez pulę kont", async () => {
    const { token } = await setup();
    h.provider.respond = () => new Response(JSON.stringify({ data: [{ id: "claude-test", type: "model" }], has_more: false }), { status: 200, headers: { "content-type": "application/json" } });
    const response = await h.json("GET", "/v1/models?limit=5", { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    expect(h.provider.calls[0]?.url).toBe("http://provider.test/v1/models?limit=5");
    expect(h.provider.calls[0]?.method).toBe("GET");
    expect(h.provider.calls[0]?.headers.get("x-api-key")).toBe("sk-ant-test-one");
  });

  test("lista modeli wymaga tokenu", async () => {
    await setup();
    expect((await h.json("GET", "/v1/models")).status).toBe(401);
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
