// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/pool-accounting.test.ts
// Responsibility:   Tests of the provider account pool accounting and of the request limits with an injected clock.
// Dependencies:     bun:test, ../src/models/pool.ts, ../src/models/limits.ts, ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl

// Moduł zawiera testy rozliczania puli kont dostawcy (żądania w toku, blokady, przypisania sesji głównych, rezerwa)
// oraz testy limitów żądań (okno przesuwne, kolejka, limit całego procesu) z wstrzykniętym zegarem, bez opóźnień.

import { describe, expect, test } from "bun:test";
import { ClientLimits, SlidingWindow } from "../src/models/limits.ts";
import { AccountPool } from "../src/models/pool.ts";
import type { PoolSettings } from "../src/models/pool.ts";
import { testConfig, testPoolSettings } from "./helpers.ts";

/** Funkcja buduje pulę kont z ręcznym zegarem; zegar zwraca sekundy. */
function makePool(names: string[], overrides: Partial<PoolSettings> = {}): { pool: AccountPool; clock: { now: number } } {
  const clock = { now: 10_000 };
  return { pool: new AccountPool({ accounts: () => names, clock: () => clock.now }, testPoolSettings(overrides)), clock };
}

describe("żądania w toku", () => {
  test("liczniki rosną i maleją, a zwolnienie bez przydziału nie daje wartości ujemnej", () => {
    const { pool } = makePool(["account-1", "account-2"]);
    pool.acquire("account-1");
    pool.acquire("account-1");
    pool.acquire("account-2");
    expect(pool.snapshot().inflight).toEqual({ "account-1": 2, "account-2": 1 });
    pool.release("account-1");
    expect(pool.snapshot().inflight).toEqual({ "account-1": 1, "account-2": 1 });
    pool.release("account-1");
    pool.release("account-1");
    pool.release("account-2");
    expect(pool.snapshot().inflight).toEqual({});
  });

  test("waga żądań w toku przesuwa wybór na konto mniej obciążone przy równym zużyciu", () => {
    const { pool } = makePool(["account-1", "account-2", "account-3"]);
    pool.acquire("account-1");
    pool.acquire("account-1");
    pool.acquire("account-2");
    expect(pool.order("background", undefined, "m", {})).toEqual(["account-3", "account-2", "account-1"]);
  });

  test("przy równych wynikach konta są przydzielane na przemian według czasu ostatniego przydziału", () => {
    const { pool, clock } = makePool(["account-1", "account-2", "account-3"]);
    const picked: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      clock.now += 1;
      picked.push(pool.pick("background", undefined, "m", {}) as string);
    }
    expect(picked).toEqual(["account-1", "account-2", "account-3", "account-1", "account-2", "account-3"]);
  });

  test("konta już wypróbowane w tym żądaniu są pomijane, a gdy wszystkie wypróbowano, pula zwraca brak", () => {
    const { pool } = makePool(["account-1", "account-2"]);
    expect(pool.pick("main", undefined, "m", {}, new Set(["account-1"]))).toBe("account-2");
    expect(pool.pick("main", undefined, "m", {}, new Set(["account-1", "account-2"]))).toBeUndefined();
  });
});

describe("blokady kont", () => {
  test("dłuższa blokada zastępuje krótszą, a krótsza nie skraca obowiązującej", () => {
    const { pool, clock } = makePool(["a"]);
    pool.reject("a", 429, { "retry-after": "100" }, "m");
    pool.reject("a", 429, { "retry-after": "30" }, "m");
    expect(pool.nextReturn("m")).toBe(clock.now + 100);
    pool.reject("a", 429, { "retry-after": "500" }, "m");
    expect(pool.nextReturn("m")).toBe(clock.now + 500);
  });

  test("blokada modelu nie blokuje innego modelu tego samego konta", () => {
    const { pool } = makePool(["a"]);
    pool.reject("a", 429, { "retry-after": "100" }, "model-x");
    expect(pool.excluded("a", "model-x")).toBe(true);
    expect(pool.excluded("a", "model-y")).toBe(false);
    expect(pool.order("main", undefined, "model-y")).toEqual(["a"]);
  });

  test("kolejne odrzucenia bez terminu podwajają okres, a przyjęcie żądania zeruje licznik", () => {
    const { pool, clock } = makePool(["a"]);
    const first = pool.reject("a", 429, {}, "m");
    expect(first.until).toBe(clock.now + testConfig().provider.unknownResetInitialSeconds);
    clock.now = first.until + 1;
    const second = pool.reject("a", 429, {}, "m");
    expect(second.until - clock.now).toBe(testConfig().provider.unknownResetInitialSeconds * 2);
    pool.accepted("a", "background", undefined);
    clock.now = second.until + 1;
    const third = pool.reject("a", 429, {}, "m");
    expect(third.until - clock.now).toBe(testConfig().provider.unknownResetInitialSeconds);
  });

  test("blokada nieznana jest ograniczona do maksimum z konfiguracji", () => {
    const { pool, clock } = makePool(["a"], { unknownResetInitialSeconds: 100, unknownResetMaxSeconds: 250 });
    for (let index = 0; index < 5; index += 1) {
      const exclusion = pool.reject("a", 429, {}, "m");
      expect(exclusion.until - clock.now).toBeLessThanOrEqual(250);
      clock.now = exclusion.until + 1;
    }
  });

  test("przywrócenie odtwarza blokadę bezterminową i pomija blokadę, której termin minął", () => {
    const { pool, clock } = makePool(["a", "b", "c"]);
    pool.restore("a", 0, "replace");
    pool.restore("b", clock.now - 5, "limit");
    pool.restore("c", clock.now + 60, "limit", "5h");
    expect(pool.excluded("a")).toBe(true);
    expect(pool.excluded("b")).toBe(false);
    expect(pool.excluded("c")).toBe(true);
    const view = pool.snapshot().exclusions;
    expect(view.find((entry) => entry.account === "a")?.until).toBeNull();
    expect(view.find((entry) => entry.account === "c")).toMatchObject({ kind: "limit", window: "5h", until: clock.now + 60 });
  });

  test("wygaśnięcie zdejmuje blokady z terminem w przeszłości i zostawia bezterminowe", () => {
    const { pool, clock } = makePool(["a", "b"]);
    pool.reject("a", 429, { "retry-after": "10" }, "m");
    pool.reject("b", 401, {}, "m");
    clock.now += 11;
    const gone = pool.expire();
    expect(gone.map(([account]) => account)).toEqual(["a"]);
    expect(pool.excluded("a", "m")).toBe(false);
    expect(pool.excluded("b", "m")).toBe(true);
  });
});

describe("sesje główne i rezerwa", () => {
  test("przypisanie sesji głównej wygasa po okresie bezczynności z konfiguracji", () => {
    const idle = testConfig().provider.mainSessionIdleSeconds;
    const { pool, clock } = makePool(["a", "b"]);
    pool.accepted("a", "main", "sesja-12345678");
    expect(pool.snapshot().mainSessions).toEqual({ "sesja-12345678": "a" });
    clock.now += idle - 1;
    pool.touchMain("sesja-12345678");
    clock.now += idle - 1;
    expect(pool.snapshot().mainSessions).toEqual({ "sesja-12345678": "a" });
    clock.now += 2;
    expect(pool.snapshot().mainSessions).toEqual({});
  });

  test("zlecenia w tle omijają konta zarezerwowane dla sesji głównych, dopóki są inne konta", () => {
    const { pool } = makePool(["a", "b", "c", "d"], { mainSessionReserveMaxShare: 0.5 });
    pool.accepted("a", "main", "sesja-aaaaaaaa");
    pool.accepted("b", "main", "sesja-bbbbbbbb");
    const order = pool.order("background", undefined, "m", {});
    expect(order.slice(0, 2).sort()).toEqual(["c", "d"]);
    expect(order.slice(2).sort()).toEqual(["a", "b"]);
  });

  test("sesja główna wraca na przypisane konto, a gdy konto jest zablokowane, dostaje inne", () => {
    const { pool } = makePool(["a", "b"]);
    pool.accepted("a", "main", "sesja-12345678");
    expect(pool.pick("main", "sesja-12345678", "m", { a: 0.8, b: 0 })).toBe("a");
    pool.reject("a", 401, {}, "m");
    expect(pool.pick("main", "sesja-12345678", "m", { b: 0 })).toBe("b");
  });

  test("reset pamięci puli usuwa blokady i przypisania", () => {
    const { pool } = makePool(["a"]);
    pool.reject("a", 401, {}, "m");
    pool.accepted("a", "main", "sesja-12345678");
    pool.reset();
    expect(pool.snapshot()).toEqual({ exclusions: [], inflight: {}, mainSessions: {} });
  });
});

describe("limity żądań z wstrzykniętym zegarem", () => {
  const windowSeconds = testConfig().rateLimit.windowSeconds;

  test("okno przesuwne zwalnia miejsce dopiero po upływie okna od najstarszego żądania", async () => {
    let now = 0;
    const limits = new ClientLimits({ perMinute: 2, concurrent: 10, windowSeconds, clock: () => now });
    expect((await limits.enter("u")).admitted).toBe(true);
    now = 10;
    expect((await limits.enter("u")).admitted).toBe(true);
    now = windowSeconds - 1;
    const denied = await limits.enter("u");
    expect(denied.admitted).toBe(false);
    expect(denied.retryAfterSeconds).toBe(2);
    now = windowSeconds;
    expect((await limits.enter("u")).admitted).toBe(true);
  });

  test("limit planu użytkownika zastępuje limit domyślny tylko dla tego użytkownika", async () => {
    const limits = new ClientLimits({ perMinute: 1, concurrent: 10, windowSeconds, clock: () => 0 });
    expect((await limits.enter("a", [3, 10])).admitted).toBe(true);
    expect((await limits.enter("a")).admitted).toBe(true);
    expect((await limits.enter("a")).admitted).toBe(true);
    expect((await limits.enter("a")).admitted).toBe(false);
    expect((await limits.enter("b")).admitted).toBe(true);
    expect((await limits.enter("b")).admitted).toBe(false);
  });

  test("limit całego procesu obejmuje wszystkich użytkowników, a kolejka zachowuje kolejność przyjścia", async () => {
    const limits = new ClientLimits({ perMinute: 100, concurrent: 5, windowSeconds, queueMax: 5, queueTimeoutSeconds: 5, gatewayConcurrent: 1 });
    expect((await limits.enter("a")).admitted).toBe(true);
    const order: string[] = [];
    const second = limits.enter("b").then((result) => (order.push("b"), result));
    const third = limits.enter("c").then((result) => (order.push("c"), result));
    expect(limits.state()).toEqual({ inflight: 1, queued: 2 });
    limits.leave("a");
    expect((await second).admitted).toBe(true);
    expect(limits.state()).toEqual({ inflight: 1, queued: 1 });
    limits.leave("b");
    expect((await third).admitted).toBe(true);
    expect(order).toEqual(["b", "c"]);
    limits.leave("c");
    expect(limits.state()).toEqual({ inflight: 0, queued: 0 });
  });

  test("żądanie, które nie doczekało się w kolejce, jest odrzucane i znika z kolejki", async () => {
    const limits = new ClientLimits({ perMinute: 100, concurrent: 1, windowSeconds, queueMax: 2, queueTimeoutSeconds: 0.05 });
    expect((await limits.enter("u")).admitted).toBe(true);
    const waited = await limits.enter("u");
    expect(waited.admitted).toBe(false);
    expect(waited.retryAfterSeconds).toBe(1);
    expect(limits.state()).toEqual({ inflight: 1, queued: 0 });
    limits.leave("u");
    expect(limits.state()).toEqual({ inflight: 0, queued: 0 });
  });

  test("zwolnienie bez dopuszczenia nie daje ujemnej liczby żądań w toku", () => {
    const limits = new ClientLimits({ perMinute: 1, concurrent: 1, windowSeconds });
    limits.leave("nikt");
    expect(limits.state()).toEqual({ inflight: 0, queued: 0 });
  });

  test("okno dla żądań nieuwierzytelnionych usuwa klucze bez zdarzeń po przekroczeniu górnej granicy kluczy", () => {
    let now = 0;
    const window = new SlidingWindow(1, windowSeconds, () => now, 2);
    expect(window.hit("a")).toBe(0);
    expect(window.hit("b")).toBe(0);
    now = windowSeconds + 1;
    expect(window.hit("c")).toBe(0);
    expect(window.hit("d")).toBe(0);
    expect(window.hit("a")).toBe(0);
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
