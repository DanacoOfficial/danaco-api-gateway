// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/postgres.integration.ts
// Responsibility:   Tests of the gateway on PostgreSQL; run only with a test database address.
// Dependencies:     ../src/config.ts, ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera testy bramy na bazie PostgreSQL. Testy uruchamiają się tylko po ustawieniu zmiennej
// `DANACO_API_GATEWAY_TEST_POSTGRES_URL` na adres pustej bazy próbnej; test czyści schemat `public` tej bazy, więc nie wolno
// wskazywać bazy z danymi. Bez zmiennej testy są pomijane.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { processEnvironment } from "../src/config.ts";
import { createHarness } from "./helpers.ts";
import type { Harness } from "./helpers.ts";

const url = processEnvironment()["DANACO_API_GATEWAY_TEST_POSTGRES_URL"];
const suite = url ? describe : describe.skip;

suite("PostgreSQL", () => {
  let h: Harness;
  beforeAll(async () => {
    const admin = new SQL(url as string);
    await admin.unsafe("DROP SCHEMA public CASCADE");
    await admin.unsafe("CREATE SCHEMA public");
    await admin.close();
    h = await createHarness({ DANACO_API_GATEWAY_DATABASE_URL: url as string });
    await h.createUser("ala@example.com");
  });
  afterAll(async () => {
    await h?.close();
  });

  test("migracje są zastosowane, a dialekt jest rozpoznany", async () => {
    expect(h.ctx.db.dialect).toBe("postgres");
    expect((await h.ctx.db.get("SELECT COUNT(*) AS n FROM schema_migrations"))?.["n"]).toBeDefined();
  });

  test("logowanie urządzenia, odnowienie, token długoterminowy i introspekcja działają na PostgreSQL", async () => {
    const tokens = await h.login("ala@example.com");
    const me = await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${tokens.access}` } });
    expect(me.body["email"]).toBe("ala@example.com");
    const renewed = await h.json("POST", "/v1/auth/refresh", { body: { refresh_token: tokens.refresh } });
    expect(renewed.status).toBe(200);
    const issued = await h.json("POST", "/v1/auth/long-lived-tokens", { headers: { authorization: `Bearer ${renewed.body["access_token"]}` }, body: { name: "pg" } });
    expect(issued.status).toBe(200);
    expect((await h.json("POST", "/v1/auth/refresh", { body: { refresh_token: tokens.refresh } })).status).toBe(401);
    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${renewed.body["access_token"]}` } })).status).toBe(401);
    const key = await h.ctx.stores.serviceKeys.create("mcp");
    const result = await h.json("POST", "/v1/auth/introspect", { headers: { authorization: `Bearer ${key.key}` }, body: { token: issued.body["token"] } });
    expect(result.body["active"]).toBe(true);
  });

  test("licznik zużycia jest zwiększany przez zapis z konfliktem, a sumy są liczbami", async () => {
    const tokens = await h.login("ala@example.com");
    for (let index = 0; index < 2; index += 1) await (await h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${tokens.access}` }, body: { model: "claude-test", max_tokens: 1, messages: [] } })).text();
    await Bun.sleep(100);
    const user = await h.ctx.stores.users.byEmail("ala@example.com");
    const rows = await h.ctx.stores.usage.rows({ userId: user!.id });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ requests: 2, inputTokens: 22, outputTokens: 14 });
    expect(typeof rows[0]?.requests).toBe("number");
    expect(await h.ctx.stores.usage.tokensFor(user!.id, "20")).toBe(36);
  });

  test("zaszyfrowane konta dostawców, plany i dziennik audytu działają na PostgreSQL", async () => {
    await h.ctx.registry.add({ name: "pg-account", kind: "apiKey", credential: { apiKey: "sk-ant-pg" } });
    expect(h.ctx.registry.usableNames()).toContain("pg-account");
    await h.ctx.stores.plans.save({ name: "pg-plan", description: "", requestsPerMinute: 5, concurrentRequests: 1, dailyTokenLimit: 7, monthlyTokenLimit: 9, allowedModels: ["a"] });
    expect(await h.ctx.stores.plans.get("pg-plan")).toMatchObject({ dailyTokenLimit: 7, monthlyTokenLimit: 9, allowedModels: ["a"] });
    await h.ctx.stores.audit.write({ actorType: "system", action: "test.pg" });
    expect((await h.ctx.stores.audit.recent(5, "test.")).length).toBe(1);
    const invitation = await h.ctx.stores.invitations.create({ plan: "standard", createdBy: "t", ttlSeconds: 60 });
    expect(await h.ctx.stores.invitations.findValid(invitation.code)).toBeDefined();
    expect(await h.ctx.stores.invitations.consume(invitation.invitation.id, "u")).toBe(true);
    expect(await h.ctx.stores.invitations.consume(invitation.invitation.id, "u")).toBe(false);
  });

  test("retencja dziennika audytu usuwa wpisy starsze niż okres z konfiguracji i zostawia nowsze", async () => {
    const day = 86400;
    const now = Math.floor(Date.now() / 1000);
    await h.ctx.stores.audit.write({ actorType: "system", action: "retention.old" });
    await h.ctx.stores.audit.write({ actorType: "system", action: "retention.edge" });
    await h.ctx.stores.audit.write({ actorType: "system", action: "retention.new" });
    await h.ctx.db.run("UPDATE audit_log SET ts = ? WHERE action = ?", [now - 40 * day, "retention.old"]);
    await h.ctx.db.run("UPDATE audit_log SET ts = ? WHERE action = ?", [now - 29 * day, "retention.edge"]);
    const before = await h.ctx.stores.audit.count();
    expect(await h.ctx.stores.audit.purge(0)).toBe(0);
    expect(await h.ctx.stores.audit.count()).toBe(before);
    expect(await h.ctx.stores.audit.purge(30)).toBe(1);
    expect(await h.ctx.stores.audit.count()).toBe(before - 1);
    expect((await h.ctx.stores.audit.recent(50, "retention.")).map((entry) => entry.action).sort()).toEqual(["retention.edge", "retention.new"]);
    expect(typeof (await h.ctx.stores.audit.count())).toBe("number");
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
