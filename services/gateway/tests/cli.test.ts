// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/cli.test.ts
// Responsibility:   Tests of the administration commands and of the database.
// Dependencies:     ../src/cli.ts, ../src/db.ts, ../src/migrations.ts, ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera testy poleceń administracyjnych wiersza poleceń: tworzenie użytkowników i zaproszeń,
// dodawanie kont dostawców z poświadczeniem ze standardowego wejścia, plany, klucze usług, tokeny,
// zużycie i dziennik audytu oraz testy bazy danych: migracje i ponowne otwarcie pliku SQLite.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAdminCommand } from "../src/cli.ts";
import type { CliIo } from "../src/cli.ts";
import { migrate, openDatabase } from "../src/db.ts";
import { MIGRATIONS } from "../src/migrations.ts";
import { createHarness, testConfig } from "./helpers.ts";
import type { Harness } from "./helpers.ts";

let h: Harness;
const busyTimeoutSeconds = testConfig().database.busyTimeoutSeconds;
afterEach(async () => {
  await h?.close();
});

/** Funkcja buduje wejście i wyjście poleceń z zapisem wypisanych wierszy. */
function io(stdin = "", env: Record<string, string> = {}): { io: CliIo; lines: string[] } {
  const lines: string[] = [];
  return { lines, io: { readStdin: async () => stdin, out: (line) => lines.push(line), env } };
}

/** Funkcja wykonuje polecenie administracyjne w bramie testowej i zwraca kod wyjścia oraz wypisany tekst. */
async function run(args: string[], stdin = "", env: Record<string, string> = {}): Promise<{ code: number; text: string }> {
  const captured = io(stdin, env);
  const code = await runAdminCommand(h.ctx, args, captured.io);
  return { code, text: captured.lines.join("\n") };
}

describe("polecenia administracyjne", () => {
  test("użytkownicy: utworzenie z hasłem ze standardowego wejścia, lista, zmiana planu, wyłączenie i uprawnienia", async () => {
    h = await createHarness();
    const created = await run(["users", "create", "--email", "admin@example.com", "--name", "Admin", "--admin", "--stdin"], "bardzo-tajne-1\n");
    expect(created).toMatchObject({ code: 0 });
    expect(created.text).toContain("administrator");
    expect(created.text).not.toContain("bardzo-tajne-1");
    const user = await h.ctx.stores.users.byEmail("admin@example.com");
    expect(user?.isAdmin).toBe(true);
    expect(user?.passwordHash.startsWith("$argon2id$")).toBe(true);

    const list = await run(["users", "list", "--json"]);
    expect(JSON.parse(list.text)).toHaveLength(1);
    expect((await run(["users", "list"])).text).toContain("admin@example.com");
    await run(["plans", "save", "--name", "pro", "--rpm", "500", "--monthly", "1000"]);
    expect((await run(["users", "set-plan", "admin@example.com", "pro"])).code).toBe(0);
    expect((await h.ctx.stores.users.byEmail("admin@example.com"))?.plan).toBe("pro");
    expect((await run(["users", "set-plan", "admin@example.com", "brak"])).code).toBe(1);
    await run(["users", "disable", "admin@example.com"]);
    expect((await h.ctx.stores.users.byEmail("admin@example.com"))?.disabled).toBe(true);
    await run(["users", "enable", user!.id]);
    await run(["users", "revoke-admin", "admin@example.com"]);
    expect((await h.ctx.stores.users.byEmail("admin@example.com"))?.isAdmin).toBe(false);
    const reset = await run(["users", "reset-password", "admin@example.com", "--secret-env", "NOWE_HASLO"], "", { NOWE_HASLO: "nowe-haslo-123" });
    expect(reset.code).toBe(0);
    expect(await run(["users", "reset-password", "admin@example.com", "--secret-env", "BRAK"])).toMatchObject({ code: 1 });
    expect((await run(["users", "create", "--email", "a@example.com"])).text).toContain("Podaj sekret");
  });

  test("wyłączenie drugiego składnika użytkownika, który utracił aplikację uwierzytelniającą", async () => {
    h = await createHarness();
    const user = await h.createUser("ala@example.com");
    await h.ctx.stores.users.setTotp(user.id, h.ctx.box.seal("ABCDEFGHIJKLMNOP"), true);
    const created = await h.ctx.stores.sessions.create(user.id, 600, "1.1.1.1", "test");
    expect((await run(["users", "reset-totp", "ala@example.com"])).code).toBe(0);
    const after = await h.ctx.stores.users.byId(user.id);
    expect(after).toMatchObject({ totpEnabled: false, totpSecret: "" });
    expect(await h.ctx.stores.sessions.find(created.cookie)).toBeUndefined();
    expect((await run(["users", "reset-totp", "nikt@example.com"])).code).toBe(1);
  });

  test("zaproszenia: utworzenie, lista i unieważnienie, a kod rejestruje użytkownika", async () => {
    h = await createHarness({ DANACO_API_GATEWAY_PUBLIC_URL: "https://brama.example" });
    const created = JSON.parse((await run(["invitations", "create", "--email", "ola@example.com", "--json"])).text) as { id: string; code: string; url: string };
    expect(created.url).toBe(`https://brama.example/register?invite=${created.code}`);
    expect((await run(["invitations", "list"])).text).toContain("ola@example.com");
    await h.ctx.auth.register({ email: "ola@example.com", name: "Ola", password: "bardzo-tajne-1", inviteCode: created.code }, "1.1.1.1");
    expect((await run(["invitations", "revoke", created.id])).code).toBe(1);
    const second = JSON.parse((await run(["invitations", "create", "--json"])).text) as { id: string };
    expect((await run(["invitations", "revoke", second.id])).code).toBe(0);
  });

  test("konta dostawców: dodanie klucza API i konta OAuth ze standardowego wejścia, lista bez sekretów, wyłączenie i usunięcie", async () => {
    h = await createHarness({}, { account: false });
    const added = await run(["providers", "add", "--name", "account-1", "--kind", "apiKey", "--label", "główne", "--stdin"], "sk-ant-sekretny-klucz-123\n");
    expect(added.code).toBe(0);
    expect(added.text).not.toContain("sk-ant-sekretny");
    const oauth = await run(["providers", "add", "--name", "account-2", "--kind", "oauth", "--stdin"], JSON.stringify({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 }));
    expect(oauth.code).toBe(0);
    expect(h.ctx.registry.usableNames().sort()).toEqual(["account-1", "account-2"]);
    const list = await run(["providers", "list"]);
    expect(list.text).toContain("account-2");
    expect(list.text).not.toContain("rt-1");
    expect((await run(["providers", "add", "--name", "x", "--kind", "oauth", "--stdin"], "nie-json")).code).toBe(1);
    expect((await run(["providers", "add", "--name", "x", "--kind", "zly", "--stdin"], "a")).code).toBe(1);
    expect((await run(["providers", "add", "--name", "zła nazwa", "--kind", "apiKey", "--stdin"], "a")).code).toBe(1);
    h.ctx.pool.reject("account-1", 401, {}, "m");
    expect(h.ctx.pool.excluded("account-1", "m")).toBe(true);
    await run(["providers", "clear", "account-1"]);
    expect(h.ctx.pool.excluded("account-1", "m")).toBe(false);
    await run(["providers", "disable", "account-1"]);
    expect(h.ctx.registry.usableNames()).toEqual(["account-2"]);
    await run(["providers", "enable", "account-1"]);
    await run(["providers", "remove", "account-2"]);
    expect(h.ctx.registry.usableNames()).toEqual(["account-1"]);
    expect((await run(["providers", "remove", "brak"])).code).toBe(1);
  });

  test("klucze usług, tokeny, zaplecza, zużycie i audyt", async () => {
    h = await createHarness();
    const key = JSON.parse((await run(["service-keys", "create", "mcp", "--json"])).text) as { key: string };
    expect(key.key).toStartWith("dnc_sk_");
    expect((await run(["service-keys", "list"])).text).toContain("mcp");
    expect((await run(["service-keys", "create", "mcp"])).code).toBe(1);
    expect((await run(["service-keys", "revoke", "mcp"])).code).toBe(0);
    expect(await h.ctx.stores.serviceKeys.verify(key.key)).toBeUndefined();

    const backends = JSON.parse((await run(["backends", "list", "--json"])).text) as Array<{ service: string; configured: boolean; key: boolean; url: string }>;
    expect(backends.find((entry) => entry.service === "mcp")).toMatchObject({ configured: true, key: true, url: "http://mcp.test" });
    expect(backends.find((entry) => entry.service === "sessions")?.configured).toBe(false);
    expect(JSON.stringify(backends)).not.toContain("mcp-secret");

    await h.createUser("ala@example.com");
    const session = await h.login("ala@example.com");
    const issued = await h.json("POST", "/v1/auth/long-lived-tokens", { headers: { authorization: `Bearer ${session.access}` }, body: { name: "ci" } });
    await h.ctx.registry.add({ name: "account-1", kind: "apiKey", credential: { apiKey: "k" } });
    await (await h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${session.access}` }, body: { model: "claude-test", max_tokens: 1, messages: [] } })).text();
    await Bun.sleep(30);
    expect((await run(["tokens", "list", "--user", "ala@example.com"])).text).toContain("ci");
    expect((await run(["tokens", "revoke", String(issued.body["id"])])).code).toBe(0);
    expect((await run(["tokens", "revoke", String(issued.body["id"])])).code).toBe(1);
    expect((await run(["usage", "--user", "ala@example.com"])).text).toContain("claude-test");
    const audit = (await run(["audit", "--limit", "100"])).text;
    for (const action of ["service_key.create", "token.revoke", "long_token.create"]) expect(audit).toContain(action);
    expect((await run(["audit", "--action", "token.revoke", "--json"])).text).toContain("token.revoke");
  });

  test("nieznane polecenie zwraca kod 2 i pomoc", async () => {
    h = await createHarness();
    const result = await run(["nic", "tu"]);
    expect(result.code).toBe(2);
    expect(result.text).toContain("Użycie");
  });
});

describe("baza danych", () => {
  test("migracje są idempotentne, a plik SQLite zachowuje dane po ponownym otwarciu", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gateway-test-"));
    try {
      const url = `sqlite:${join(dir, "nested", "gateway.sqlite")}`;
      const first = await openDatabase(url, busyTimeoutSeconds);
      expect(await migrate(first)).toEqual(MIGRATIONS.map((migration) => migration.version));
      expect(await migrate(first)).toEqual([]);
      await first.run("INSERT INTO plans (name, created_at) VALUES (?, ?)", ["trwaly", 1]);
      await first.close();
      const second = await openDatabase(url, busyTimeoutSeconds);
      expect(await migrate(second)).toEqual([]);
      expect((await second.get("SELECT name FROM plans"))?.["name"]).toBe("trwaly");
      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transakcja jest wycofywana po błędzie", async () => {
    const db = await openDatabase("sqlite::memory:", busyTimeoutSeconds);
    await migrate(db);
    await expect(
      db.tx(async (tx) => {
        await tx.run("INSERT INTO plans (name, created_at) VALUES (?, ?)", ["a", 1]);
        throw new Error("błąd");
      }),
    ).rejects.toThrow("błąd");
    expect(await db.all("SELECT * FROM plans")).toEqual([]);
    await db.close();
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
