// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/audit-retention.test.ts
// Responsibility:   Tests of the audit log retention: purge by age, disabled retention, configuration and the periodic job.
// Dependencies:     bun:test, ../src/config.ts, ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl

// Moduł zawiera testy retencji dziennika audytu na SQLite: usuwanie wpisów starszych niż okres z konfiguracji, wyłączenie retencji
// wartością zero, granicę okresu, walidację ustawienia oraz samoczynne czyszczenie przez zadanie okresowe.

import { afterEach, describe, expect, test } from "bun:test";
import { ConfigError, ENV_PREFIX, loadConfig } from "../src/config.ts";
import { MASTER_KEY, createHarness, testConfig } from "./helpers.ts";
import type { Harness } from "./helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const day = 86400;

/** Funkcja zapisuje wpis audytu i ustawia jego wiek w dniach (czas zapisu cofnięty o podaną liczbę dni). */
async function writeAged(harness: Harness, action: string, ageDays: number, now: number): Promise<void> {
  await harness.ctx.stores.audit.write({ actorType: "system", action });
  await harness.ctx.db.run("UPDATE audit_log SET ts = ? WHERE action = ?", [Math.floor(now - ageDays * day), action]);
}

describe("retencja dziennika audytu", () => {
  test("czyszczenie usuwa wpisy starsze niż okres i zostawia młodsze", async () => {
    h = await createHarness();
    const now = Math.floor(Date.now() / 1000);
    await writeAged(h, "retention.old", 40, now);
    await writeAged(h, "retention.older", 400, now);
    await writeAged(h, "retention.edge", 29, now);
    await writeAged(h, "retention.new", 0, now);
    const before = await h.ctx.stores.audit.count();
    expect(await h.ctx.stores.audit.purge(30, now)).toBe(2);
    expect(await h.ctx.stores.audit.count()).toBe(before - 2);
    const left = (await h.ctx.stores.audit.recent(100, "retention.")).map((entry) => entry.action).sort();
    expect(left).toEqual(["retention.edge", "retention.new"]);
  });

  test("granica okresu: wpis o dokładnie tym wieku zostaje, a o sekundę starszy jest usuwany", async () => {
    h = await createHarness();
    const now = 2_000_000_000;
    await h.ctx.stores.audit.write({ actorType: "system", action: "boundary.keep" });
    await h.ctx.stores.audit.write({ actorType: "system", action: "boundary.drop" });
    await h.ctx.db.run("UPDATE audit_log SET ts = ? WHERE action = 'boundary.keep'", [now - 7 * day]);
    await h.ctx.db.run("UPDATE audit_log SET ts = ? WHERE action = 'boundary.drop'", [now - 7 * day - 1]);
    expect(await h.ctx.stores.audit.purge(7, now)).toBe(1);
    expect((await h.ctx.stores.audit.recent(10, "boundary.")).map((entry) => entry.action)).toEqual(["boundary.keep"]);
  });

  test("retencja zero wyłącza usuwanie, a ponowne czyszczenie niczego nie usuwa", async () => {
    h = await createHarness();
    const now = Math.floor(Date.now() / 1000);
    await writeAged(h, "retention.ancient", 5000, now);
    const before = await h.ctx.stores.audit.count();
    expect(await h.ctx.stores.audit.purge(0, now)).toBe(0);
    expect(await h.ctx.stores.audit.count()).toBe(before);
    expect(await h.ctx.stores.audit.purge(30, now)).toBe(1);
    expect(await h.ctx.stores.audit.purge(30, now)).toBe(0);
  });

  test("tabela audytu zapisana przez operacje bramy mieści się w retencji domyślnej", async () => {
    h = await createHarness();
    await h.createUser("ala@example.com");
    await h.login("ala@example.com");
    const before = await h.ctx.stores.audit.count();
    expect(before).toBeGreaterThan(0);
    expect(await h.ctx.stores.audit.purge(testConfig().maintenance.auditRetentionDays)).toBe(0);
    expect(await h.ctx.stores.audit.count()).toBe(before);
  });

  test("zadanie okresowe samo usuwa stare wpisy w odstępie i okresie z konfiguracji", async () => {
    h = await createHarness({ [`${ENV_PREFIX}SWEEP_INTERVAL_SECONDS`]: "1", [`${ENV_PREFIX}AUDIT_RETENTION_DAYS`]: "1" });
    const now = Math.floor(Date.now() / 1000);
    for (let index = 0; index < 20; index += 1) await writeAged(h, `retention.job.${index}`, 3, now);
    await writeAged(h, "retention.job.fresh", 0, now);
    expect((await h.ctx.stores.audit.recent(100, "retention.job.")).length).toBe(21);
    await Bun.sleep(1500);
    expect((await h.ctx.stores.audit.recent(100, "retention.job.")).map((entry) => entry.action)).toEqual(["retention.job.fresh"]);
  });
});

describe("ustawienie retencji", () => {
  const base = { [`${ENV_PREFIX}MASTER_KEY`]: MASTER_KEY };

  test("wartość domyślna to 365 dni, a zakres to od 0 do 36500", () => {
    expect(loadConfig(base).maintenance.auditRetentionDays).toBe(365);
    expect(loadConfig({ ...base, [`${ENV_PREFIX}AUDIT_RETENTION_DAYS`]: "0" }).maintenance.auditRetentionDays).toBe(0);
    expect(loadConfig({ ...base, [`${ENV_PREFIX}AUDIT_RETENTION_DAYS`]: "90" }).maintenance.auditRetentionDays).toBe(90);
    expect(() => loadConfig({ ...base, [`${ENV_PREFIX}AUDIT_RETENTION_DAYS`]: "-1" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, [`${ENV_PREFIX}AUDIT_RETENTION_DAYS`]: "36501" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, [`${ENV_PREFIX}AUDIT_RETENTION_DAYS`]: "rok" })).toThrow("AUDIT_RETENTION_DAYS");
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
