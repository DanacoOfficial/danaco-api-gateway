// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/memory-limits.test.ts
// Responsibility:   Tests that every in-memory structure growing with input data has a limit or expiry.
// Dependencies:     bun:test, ../src/models/limits.ts, ../src/models/pool.ts, ../src/models/account-limits.ts, ../src/util.ts, ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl

// Moduł zawiera testy ograniczeń pamięci: okna limitów żądań, pamięć podręczna tokenów, sumy zużycia, przypisania sesji
// głównych, limity modeli kont, blokady kont oraz czytanie treści żądań i odpowiedzi błędów dostawcy z limitem bajtów.
// Każda struktura rosnąca z danymi wejściowymi ma test: po przekroczeniu granicy albo po upływie czasu liczba wpisów maleje.

import { afterEach, describe, expect, test } from "bun:test";
import { AccountLimitsState } from "../src/models/account-limits.ts";
import { ClientLimits, SlidingWindow } from "../src/models/limits.ts";
import { AccountPool } from "../src/models/pool.ts";
import { UsageScanner } from "../src/models/usage.ts";
import { readLimited, readPrefix } from "../src/util.ts";
import { createHarness, testConfig, testPoolSettings } from "./helpers.ts";
import type { Harness } from "./helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const windowSeconds = testConfig().rateLimit.windowSeconds;
const keys = 50;

/** Funkcja buduje strumień fragmentów o stałym rozmiarze i zlicza, ile fragmentów odczytano oraz czy strumień przerwano. */
function countingStream(chunkBytes: number, chunks: number): { stream: ReadableStream<Uint8Array>; state: { pulled: number; cancelled: boolean } } {
  const state = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    /** Metoda przekazuje kolejny fragment strumienia i zlicza odczyty. */
    pull(controller) {
      if (state.pulled >= chunks) return controller.close();
      state.pulled += 1;
      controller.enqueue(new Uint8Array(chunkBytes).fill(97));
    },
    /** Metoda zapisuje, że czytający przerwał strumień. */
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

describe("okna limitów żądań użytkowników", () => {
  test("po upływie okna przegląd usuwa okna i nadpisane limity wszystkich kluczy", async () => {
    let now = 0;
    const limits = new ClientLimits({ perMinute: 5, concurrent: 5, windowSeconds, clock: () => now });
    for (let index = 0; index < keys; index += 1) {
      await limits.enter(`u${index}`, [5, 5]);
      limits.leave(`u${index}`);
    }
    expect(limits.sizes()).toMatchObject({ windows: keys, overrides: keys, inflight: 0, waiters: 0 });
    expect(limits.sweep()).toBe(0);
    now = windowSeconds;
    expect(limits.sweep()).toBe(keys);
    expect(limits.sizes()).toEqual({ windows: 0, overrides: 0, inflight: 0, waiters: 0 });
  });

  test("przegląd nie usuwa kluczy z żądaniem w toku ani z żądaniem w kolejce", async () => {
    let now = 0;
    const limits = new ClientLimits({ perMinute: 5, concurrent: 1, windowSeconds, queueMax: 2, queueTimeoutSeconds: 30, clock: () => now });
    await limits.enter("w-toku");
    const waiting = limits.enter("w-toku");
    now = windowSeconds * 2;
    expect(limits.sweep()).toBe(0);
    expect(limits.sizes().windows).toBe(1);
    limits.leave("w-toku");
    expect((await waiting).admitted).toBe(true);
    limits.leave("w-toku");
    limits.sweep();
    expect(limits.sizes()).toEqual({ windows: 0, overrides: 0, inflight: 0, waiters: 0 });
  });

  test("kolejka oczekujących nie przekracza długości z konfiguracji", async () => {
    const limits = new ClientLimits({ perMinute: 100, concurrent: 1, windowSeconds, queueMax: 3, queueTimeoutSeconds: 30 });
    await limits.enter("u");
    const waiting = [limits.enter("u"), limits.enter("u"), limits.enter("u")];
    expect(limits.sizes().waiters).toBe(3);
    const refused = await limits.enter("u");
    expect(refused.admitted).toBe(false);
    expect(limits.sizes().waiters).toBe(3);
    for (let index = 0; index < 4; index += 1) limits.leave("u");
    expect((await Promise.all(waiting)).every((result) => result.admitted)).toBe(true);
    for (let index = 0; index < 3; index += 1) limits.leave("u");
    expect(limits.state()).toEqual({ inflight: 0, queued: 0 });
  });

  test("okno żądań nieuwierzytelnionych ma twardą granicę kluczy i usuwa najdawniej użyte, a po upływie okna wraca do zera", () => {
    let now = 0;
    const maxKeys = 10;
    const window = new SlidingWindow(3, windowSeconds, () => now, maxKeys);
    for (let index = 0; index < keys; index += 1) {
      window.hit(`ip-${index}`);
      window.hit("stały-klient");
      expect(window.size()).toBeLessThanOrEqual(maxKeys);
    }
    expect(window.size()).toBe(maxKeys);
    now = windowSeconds;
    expect(window.sweep()).toBe(maxKeys);
    expect(window.size()).toBe(0);
  });
});

describe("pamięć podręczna tokenów i sumy zużycia", () => {
  test("pamięć podręczna tokenów nie przekracza granicy wpisów, a przegląd usuwa wygasłe wpisy", async () => {
    h = await createHarness({ DANACO_API_GATEWAY_TOKEN_CACHE_SECONDS: "1", DANACO_API_GATEWAY_TOKEN_CACHE_MAX_ENTRIES: "3" });
    const tokens: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      await h.createUser(`u${index}@example.com`);
      tokens.push((await h.login(`u${index}@example.com`)).access);
    }
    for (const token of tokens) {
      await h.ctx.auth.authenticate(token);
      expect(h.ctx.auth.cacheSize()).toBeLessThanOrEqual(3);
    }
    expect(h.ctx.auth.cacheSize()).toBeGreaterThan(0);
    await Bun.sleep(1100);
    expect(h.ctx.auth.sweepCache()).toBeGreaterThan(0);
    expect(h.ctx.auth.cacheSize()).toBe(0);
  });

  test("przegląd usuwa sumy zużycia użytkowników po upływie czasu ważności", async () => {
    h = await createHarness({ DANACO_API_GATEWAY_USAGE_CACHE_SECONDS: "1" });
    const plan = { name: "limitowany", description: "", requestsPerMinute: 100, concurrentRequests: 5, dailyTokenLimit: 1_000_000, monthlyTokenLimit: 0, allowedModels: [] };
    for (let index = 0; index < 5; index += 1) {
      const user = await h.createUser(`u${index}@example.com`);
      await h.ctx.meter.enforce(user.id, plan);
    }
    expect(h.ctx.meter.size()).toBe(5);
    await Bun.sleep(1100);
    expect(h.ctx.meter.sweep()).toBe(5);
    expect(h.ctx.meter.size()).toBe(0);
  });

  test("zadanie okresowe samo usuwa wygasłe okna limitów w odstępie z konfiguracji", async () => {
    h = await createHarness({ DANACO_API_GATEWAY_RATE_WINDOW_SECONDS: "1", DANACO_API_GATEWAY_MEMORY_SWEEP_INTERVAL_SECONDS: "1" });
    for (let index = 0; index < keys; index += 1) {
      await h.ctx.clientLimits.enter(`u${index}`);
      h.ctx.clientLimits.leave(`u${index}`);
    }
    expect(h.ctx.clientLimits.sizes().windows).toBe(keys);
    await Bun.sleep(2400);
    expect(h.ctx.clientLimits.sizes()).toEqual({ windows: 0, overrides: 0, inflight: 0, waiters: 0 });
  });
});

describe("pula kont i limity kont", () => {
  /** Funkcja buduje pulę kont z ręcznym zegarem i zmienną listą kont. */
  function makePool(names: string[], overrides: Parameters<typeof testPoolSettings>[0] = {}): { pool: AccountPool; clock: { now: number }; names: string[] } {
    const clock = { now: 10_000 };
    return { pool: new AccountPool({ accounts: () => names, clock: () => clock.now }, testPoolSettings(overrides)), clock, names };
  }

  test("przypisania sesji głównych nie przekraczają granicy, a najdawniej aktywne są usuwane pierwsze", () => {
    const { pool, clock } = makePool(["a", "b"], { mainSessionMaxPins: 5 });
    for (let index = 0; index < keys; index += 1) {
      clock.now += 1;
      pool.accepted("a", "main", `sesja-${String(index).padStart(8, "0")}`);
      expect(pool.sizes().mainPins).toBeLessThanOrEqual(5);
    }
    const kept = Object.keys(pool.snapshot().mainSessions).sort();
    expect(kept).toEqual(Array.from({ length: 5 }, (_unused, index) => `sesja-${String(keys - 5 + index).padStart(8, "0")}`));
  });

  test("przegląd puli usuwa przypisania po okresie bezczynności oraz wpisy kont, które zniknęły z listy", () => {
    const { pool, clock, names } = makePool(["a", "b", "c"]);
    for (const account of names) {
      pool.pick("background", undefined, "m");
      pool.reject(account, 429, {}, "m");
    }
    pool.accepted("a", "main", "sesja-12345678");
    expect(pool.sizes()).toMatchObject({ mainPins: 1, lastAssigned: 3, unknownCounts: 2, exclusions: 3 });
    names.splice(1);
    clock.now += testConfig().provider.mainSessionIdleSeconds + 1;
    pool.expire();
    expect(pool.sizes()).toEqual({ exclusions: 0, unknownCounts: 0, inflight: 0, mainPins: 0, lastAssigned: 1 });
  });

  test("blokady modeli nie rosną z liczbą nazw modeli: wygasają po terminie", () => {
    const { pool, clock } = makePool(["a"]);
    for (let index = 0; index < keys; index += 1) pool.reject("a", 429, { "retry-after": "30" }, `model-${index}`);
    expect(pool.sizes().exclusions).toBe(keys);
    clock.now += 31;
    expect(pool.expire()).toHaveLength(keys);
    expect(pool.sizes().exclusions).toBe(0);
  });

  test("limity modeli jednego konta mają granicę z konfiguracji i zachowują najświeższy limit", () => {
    const clock = { now: 1_000 };
    const state = new AccountLimitsState([401, 403], 3, () => clock.now);
    for (let index = 0; index < keys; index += 1) {
      clock.now += 1;
      state.recordResponse("a", 429, { "retry-after": "600" }, "traffic", `model-${index}`);
      expect(state.sizes().modelLimits).toBeLessThanOrEqual(3);
    }
    expect(Object.keys(state.snapshot()["a"]?.model_limits ?? {})).toContain(`model-${keys - 1}`);
    state.forget("a");
    expect(state.sizes()).toEqual({ accounts: 0, modelLimits: 0 });
  });

  test("limity modeli po terminie odnowienia są usuwane przy kolejnym zapisie odpowiedzi", () => {
    const clock = { now: 1_000 };
    const state = new AccountLimitsState([401, 403], 64, () => clock.now);
    for (let index = 0; index < 10; index += 1) state.recordResponse("a", 429, { "retry-after": "30" }, "traffic", `model-${index}`);
    expect(state.sizes().modelLimits).toBe(10);
    clock.now += 31;
    state.recordResponse("a", 429, { "retry-after": "30" }, "traffic", "nowy-model");
    expect(state.sizes().modelLimits).toBe(1);
  });
});

describe("czytanie treści z limitem bajtów", () => {
  test("treść żądania większa niż limit jest odrzucana po przerwaniu czytania, bez czytania reszty", async () => {
    const { stream, state } = countingStream(1024, 10_000);
    const result = await readLimited({ body: stream }, 4096);
    expect(result).toBeUndefined();
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThanOrEqual(6);
  });

  test("treść w granicy limitu jest czytana w całości", async () => {
    const { stream } = countingStream(1024, 4);
    const result = await readLimited({ body: stream }, 4096);
    expect(result?.byteLength).toBe(4096);
    expect(await readLimited({ body: null }, 10)).toEqual(new Uint8Array(0));
  });

  test("odczyt początku treści zatrzymuje się na limicie i przerywa strumień", async () => {
    const { stream, state } = countingStream(1024, 10_000);
    const prefix = await readPrefix({ body: stream }, 3000);
    expect(prefix.byteLength).toBe(3000);
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThanOrEqual(4);
  });

  test("odczyt liczników zużycia z odpowiedzi kończy się po przekroczeniu limitu bajtów", () => {
    const scanner = new UsageScanner("text/event-stream", 1000);
    scanner.push(new TextEncoder().encode(`${" ".repeat(1500)}\n`));
    scanner.push(new TextEncoder().encode('data: {"type":"message_delta","usage":{"output_tokens":9}}\n\n'));
    expect(scanner.result()).toBeUndefined();
  });

  test("ogromna odpowiedź błędu dostawcy jest czytana tylko do limitu z konfiguracji", async () => {
    h = await createHarness({ DANACO_API_GATEWAY_PROVIDER_ERROR_READ_LIMIT_BYTES: "2048" });
    const user = await h.createUser("ala@example.com");
    expect(user.id).not.toBe("");
    const { access } = await h.login("ala@example.com");
    const { stream, state } = countingStream(1024, 100_000);
    h.provider.respond = () => new Response(stream, { status: 429, headers: { "content-type": "application/json", "retry-after": "600" } });
    const response = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${access}` }, body: { model: "claude-test", max_tokens: 1, messages: [] } });
    expect(response.status).toBe(429);
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThanOrEqual(4);
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
