// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/auth.test.ts
// Responsibility:   Tests of device login, tokens, long-lived tokens and introspection.
// Dependencies:     ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera testy integracyjne uwierzytelniania zgodne z umową interfejsu: logowanie urządzenia
// od początku do końca, odnowienie tokenów, tokeny długoterminowe, wylogowanie, informacje o
// użytkowniku oraz introspekcja dla usług zaplecza z kluczem usługi.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHarness } from "./helpers.ts";
import type { Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  await h.createUser("ala@example.com");
});
afterEach(async () => {
  await h.close();
});

/** Funkcja rozpoczyna logowanie urządzenia i zwraca odpowiedź punktu `device`. */
async function startDevice(): Promise<{ device_code: string; user_code: string; verification_uri: string; interval: number; expires_in: number }> {
  const response = await h.json("POST", "/v1/auth/device", { body: { client_name: "Danaco Code" } });
  expect(response.status).toBe(200);
  return response.body as never;
}

describe("logowanie urządzenia", () => {
  test("odpowiedź na żądanie kodu zawiera pola z umowy", async () => {
    const device = await startDevice();
    expect(device.device_code).toMatch(/^dnc_dc_/);
    expect(device.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(device.verification_uri).toBe("https://gateway.test/device");
    expect(device.interval).toBe(5);
    expect(device.expires_in).toBe(600);
  });

  test("przebieg od początku do końca: oczekiwanie, zatwierdzenie, tokeny, me", async () => {
    const device = await startDevice();
    const pending = await h.json("POST", "/v1/auth/token", { body: { device_code: device.device_code } });
    expect(pending.status).toBe(400);
    expect(pending.body).toEqual({ error: "authorization_pending" });

    const user = await h.ctx.stores.users.byEmail("ala@example.com");
    await h.ctx.auth.decideDevice(device.user_code.toLowerCase().replace("-", " "), user!, true, "127.0.0.1");

    const done = await h.json("POST", "/v1/auth/token", { body: { device_code: device.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" } });
    expect(done.status).toBe(200);
    expect(done.body["access_token"]).toMatch(/^dnc_at_/);
    expect(done.body["refresh_token"]).toMatch(/^dnc_rt_/);
    expect(done.body["expires_in"]).toBe(3600);
    expect(done.body["user"]).toMatchObject({ email: "ala@example.com", plan: "standard" });

    const me = await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${done.body["access_token"]}` } });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ email: "ala@example.com", name: "ala", plan: "standard" });
    expect(Object.keys(me.body).sort()).toEqual(["email", "id", "name", "plan"]);

    const again = await h.json("POST", "/v1/auth/token", { body: { device_code: device.device_code } });
    expect(again.body).toEqual({ error: "expired_token" });
  });

  test("zbyt szybkie odpytywanie daje slow_down i wydłuża odstęp", async () => {
    const device = await startDevice();
    await h.json("POST", "/v1/auth/token", { body: { device_code: device.device_code } });
    const fast = await h.json("POST", "/v1/auth/token", { body: { device_code: device.device_code } });
    expect(fast.body).toEqual({ error: "slow_down" });
    const record = await h.ctx.stores.devices.byDeviceCode(device.device_code);
    expect(record?.intervalSeconds).toBe(10);
  });

  test("odrzucenie kodu daje access_denied, a nieznany i wygasły kod expired_token", async () => {
    const device = await startDevice();
    const user = await h.ctx.stores.users.byEmail("ala@example.com");
    await h.ctx.auth.decideDevice(device.user_code, user!, false, "127.0.0.1");
    expect((await h.json("POST", "/v1/auth/token", { body: { device_code: device.device_code } })).body).toEqual({ error: "access_denied" });
    expect((await h.json("POST", "/v1/auth/token", { body: { device_code: "dnc_dc_nieznany" } })).body).toEqual({ error: "expired_token" });

    const second = await startDevice();
    await h.ctx.db.run("UPDATE device_codes SET expires_at = 1 WHERE user_code = ?", [second.user_code]);
    expect((await h.json("POST", "/v1/auth/token", { body: { device_code: second.device_code } })).body).toEqual({ error: "expired_token" });
    await expect(h.ctx.auth.decideDevice(second.user_code, user!, true, "127.0.0.1")).rejects.toMatchObject({ code: "unknown_user_code" });
  });

  test("brak pola device_code jest błędem żądania", async () => {
    const response = await h.json("POST", "/v1/auth/token", { body: {} });
    expect(response.status).toBe(400);
    expect(response.body["error"]).toBe("invalid_request");
  });

  test("kod urządzenia można zatwierdzić tylko raz", async () => {
    const device = await startDevice();
    const user = await h.ctx.stores.users.byEmail("ala@example.com");
    await h.ctx.auth.decideDevice(device.user_code, user!, true, "127.0.0.1");
    await expect(h.ctx.auth.decideDevice(device.user_code, user!, true, "127.0.0.1")).rejects.toMatchObject({ code: "unknown_user_code" });
  });

  test("żądania kodu urządzenia są ograniczane na adres IP", async () => {
    const statuses: number[] = [];
    for (let index = 0; index < 35; index += 1) statuses.push((await h.call("POST", "/v1/auth/device", { ip: "203.0.113.9", body: {} })).status);
    expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
    expect(statuses.slice(30).every((status) => status === 429)).toBe(true);
  });

  test("wyłączone konto nie dostaje tokenów po zatwierdzeniu", async () => {
    const device = await startDevice();
    const user = await h.ctx.stores.users.byEmail("ala@example.com");
    await h.ctx.auth.decideDevice(device.user_code, user!, true, "127.0.0.1");
    await h.ctx.stores.users.update(user!.id, { disabled: true });
    expect((await h.json("POST", "/v1/auth/token", { body: { device_code: device.device_code } })).body).toEqual({ error: "access_denied" });
  });
});

describe("tokeny", () => {
  test("żądanie bez tokenu albo z nieznanym tokenem dostaje 401 z nagłówkiem WWW-Authenticate", async () => {
    const none = await h.json("GET", "/v1/auth/me");
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain("Bearer");
    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: "Bearer dnc_at_nieznany" } })).status).toBe(401);
    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: "Basic abc" } })).status).toBe(401);
  });

  test("odnowienie wydaje nową parę, a stary token odnowienia przestaje działać", async () => {
    const first = await h.login("ala@example.com");
    const renewed = await h.json("POST", "/v1/auth/refresh", { body: { refresh_token: first.refresh } });
    expect(renewed.status).toBe(200);
    expect(renewed.body["access_token"]).not.toBe(first.access);
    expect(renewed.body["refresh_token"]).not.toBe(first.refresh);
    const me = await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${renewed.body["access_token"]}` } });
    expect(me.status).toBe(200);
    const reused = await h.json("POST", "/v1/auth/refresh", { body: { refresh_token: first.refresh } });
    expect(reused.status).toBe(401);
    expect(reused.body["error"]).toBe("invalid_grant");
  });

  test("ponowne użycie tokenu odnowienia unieważnia całą rodzinę tokenów", async () => {
    const first = await h.login("ala@example.com");
    const renewed = await h.json("POST", "/v1/auth/refresh", { body: { refresh_token: first.refresh } });
    await h.json("POST", "/v1/auth/refresh", { body: { refresh_token: first.refresh } });
    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${renewed.body["access_token"]}` } })).status).toBe(401);
    expect((await h.json("POST", "/v1/auth/refresh", { body: { refresh_token: renewed.body["refresh_token"] } })).status).toBe(401);
  });

  test("token dostępu wygasa po upływie terminu", async () => {
    const tokens = await h.login("ala@example.com");
    await h.ctx.db.run("UPDATE tokens SET expires_at = 1 WHERE kind = 'access'");
    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${tokens.access}` } })).status).toBe(401);
    expect((await h.json("POST", "/v1/auth/refresh", { body: { refresh_token: "dnc_rt_nieznany" } })).status).toBe(401);
  });

  test("wylogowanie unieważnia token dostępu i token odnowienia", async () => {
    const tokens = await h.login("ala@example.com");
    const out = await h.json("POST", "/v1/auth/logout", { headers: { authorization: `Bearer ${tokens.access}` }, body: {} });
    expect(out.status).toBe(200);
    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${tokens.access}` } })).status).toBe(401);
    expect((await h.json("POST", "/v1/auth/refresh", { body: { refresh_token: tokens.refresh } })).status).toBe(401);
  });

  test("wyłączenie konta unieważnia istniejące tokeny", async () => {
    const tokens = await h.login("ala@example.com");
    const user = await h.ctx.stores.users.byEmail("ala@example.com");
    await h.ctx.stores.users.update(user!.id, { disabled: true });
    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${tokens.access}` } })).status).toBe(401);
  });

  test("pamięć podręczna tokenów skraca zapytania, a unieważnienie czyści ją natychmiast", async () => {
    const cached = await createHarness({ DANACO_API_GATEWAY_TOKEN_CACHE_SECONDS: "60" });
    await cached.createUser("ala@example.com");
    const tokens = await cached.login("ala@example.com");
    const headers = { authorization: `Bearer ${tokens.access}` };
    expect((await cached.json("GET", "/v1/auth/me", { headers })).status).toBe(200);
    await cached.ctx.db.run("DELETE FROM tokens");
    expect((await cached.json("GET", "/v1/auth/me", { headers })).status).toBe(200);
    cached.ctx.auth.invalidateCache();
    expect((await cached.json("GET", "/v1/auth/me", { headers })).status).toBe(401);
    await cached.close();
  });
});

describe("tokeny długoterminowe", () => {
  test("zalogowany użytkownik wydaje, wylicza i unieważnia własne tokeny, a token działa jako Bearer", async () => {
    const session = await h.login("ala@example.com");
    const issued = await h.json("POST", "/v1/auth/long-lived-tokens", { headers: { authorization: `Bearer ${session.access}` }, body: { name: "GitHub Actions" } });
    expect(issued.status).toBe(200);
    expect(issued.body["token"]).toMatch(/^dnc_lt_/);
    expect(typeof issued.body["id"]).toBe("string");
    expect(typeof issued.body["created_at"]).toBe("string");
    expect(issued.body["expires_at"]).toBeNull();
    const long = String(issued.body["token"]);

    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${long}` } })).body).toMatchObject({ email: "ala@example.com" });
    const models = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${long}` }, body: { model: "claude-test", max_tokens: 5, messages: [{ role: "user", content: "hej" }] } });
    expect(models.status).toBe(200);

    const list = await h.json("GET", "/v1/auth/long-lived-tokens", { headers: { authorization: `Bearer ${long}` } });
    const tokens = list.body["tokens"] as Array<Record<string, unknown>>;
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.["name"]).toBe("GitHub Actions");
    expect(JSON.stringify(list.body)).not.toContain(long);
    expect(tokens[0]?.["last_used_at"]).not.toBeNull();

    const denied = await h.json("POST", "/v1/auth/long-lived-tokens", { headers: { authorization: `Bearer ${long}` }, body: {} });
    expect(denied.status).toBe(403);
    expect(denied.body["code"]).toBe("session_token_required");

    const removed = await h.json("DELETE", `/v1/auth/long-lived-tokens/${issued.body["id"]}`, { headers: { authorization: `Bearer ${session.access}` } });
    expect(removed.status).toBe(200);
    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${long}` } })).status).toBe(401);
    expect((await h.json("DELETE", `/v1/auth/long-lived-tokens/${issued.body["id"]}`, { headers: { authorization: `Bearer ${session.access}` } })).status).toBe(404);
  });

  test("użytkownik nie widzi ani nie unieważnia cudzych tokenów, a wylogowanie nie niszczy tokenu długoterminowego", async () => {
    await h.createUser("ola@example.com");
    const ala = await h.login("ala@example.com");
    const ola = await h.login("ola@example.com");
    const issued = await h.json("POST", "/v1/auth/long-lived-tokens", { headers: { authorization: `Bearer ${ala.access}` }, body: { expires_in_days: 30 } });
    expect(issued.body["expires_at"]).not.toBeNull();
    const foreign = await h.json("GET", "/v1/auth/long-lived-tokens", { headers: { authorization: `Bearer ${ola.access}` } });
    expect(foreign.body["tokens"]).toEqual([]);
    expect((await h.json("DELETE", `/v1/auth/long-lived-tokens/${issued.body["id"]}`, { headers: { authorization: `Bearer ${ola.access}` } })).status).toBe(404);
    await h.json("POST", "/v1/auth/logout", { headers: { authorization: `Bearer ${ala.access}` }, body: {} });
    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${issued.body["token"]}` } })).status).toBe(200);
  });

  test("administrator unieważnia dowolny token, a wyłączenie konta unieważnia także tokeny długoterminowe", async () => {
    const session = await h.login("ala@example.com");
    const issued = await h.json("POST", "/v1/auth/long-lived-tokens", { headers: { authorization: `Bearer ${session.access}` }, body: {} });
    const { AdminService } = await import("../src/admin.ts");
    const admin = new AdminService(h.ctx);
    expect((await admin.listLongLivedTokens())).toHaveLength(1);
    await admin.revokeToken({ type: "admin", id: "test" }, String(issued.body["id"]));
    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${issued.body["token"]}` } })).status).toBe(401);
    const second = await h.json("POST", "/v1/auth/long-lived-tokens", { headers: { authorization: `Bearer ${session.access}` }, body: {} });
    await admin.setDisabled({ type: "admin", id: "test" }, "ala@example.com", true);
    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${second.body["token"]}` } })).status).toBe(401);
  });
});

describe("introspekcja", () => {
  test("usługa z kluczem usługi sprawdza token użytkownika", async () => {
    const tokens = await h.login("ala@example.com");
    const key = await h.ctx.stores.serviceKeys.create("mcp");
    const headers = { authorization: `Bearer ${key.key}` };
    const active = await h.json("POST", "/v1/auth/introspect", { headers, body: { token: tokens.access } });
    expect(active.status).toBe(200);
    const user = await h.ctx.stores.users.byEmail("ala@example.com");
    expect(active.body["active"]).toBe(true);
    expect(active.body["user_id"]).toBe(user!.id);
    expect(active.body["scopes"]).toEqual(["models", "code"]);
    expect(typeof active.body["expires_at"]).toBe("string");
    const inactive = await h.json("POST", "/v1/auth/introspect", { headers, body: { token: "dnc_at_nieznany" } });
    expect(inactive.body).toEqual({ active: false });
    await h.json("POST", "/v1/auth/logout", { headers: { authorization: `Bearer ${tokens.access}` }, body: {} });
    expect((await h.json("POST", "/v1/auth/introspect", { headers, body: { token: tokens.access } })).body).toEqual({ active: false });
  });

  test("introspekcja bez klucza usługi albo z tokenem użytkownika jest odrzucana", async () => {
    const tokens = await h.login("ala@example.com");
    expect((await h.json("POST", "/v1/auth/introspect", { body: { token: tokens.access } })).status).toBe(401);
    expect((await h.json("POST", "/v1/auth/introspect", { headers: { authorization: `Bearer ${tokens.access}` }, body: { token: tokens.access } })).status).toBe(401);
    const key = await h.ctx.stores.serviceKeys.create("mcp");
    await h.ctx.stores.serviceKeys.revoke("mcp");
    expect((await h.json("POST", "/v1/auth/introspect", { headers: { authorization: `Bearer ${key.key}` }, body: { token: tokens.access } })).status).toBe(401);
  });

  test("token długoterminowy bez terminu ma w introspekcji pole expires_at równe null", async () => {
    const session = await h.login("ala@example.com");
    const issued = await h.json("POST", "/v1/auth/long-lived-tokens", { headers: { authorization: `Bearer ${session.access}` }, body: {} });
    const key = await h.ctx.stores.serviceKeys.create("components");
    const result = await h.json("POST", "/v1/auth/introspect", { headers: { authorization: `Bearer ${key.key}` }, body: { token: issued.body["token"] } });
    expect(result.body["active"]).toBe(true);
    expect(result.body["expires_at"]).toBeNull();
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
