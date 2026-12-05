// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/proxy-timeouts.test.ts
// Responsibility:   Tests of the proxy under time limits: provider timeout, client queue, account selection window and release of resources.
// Dependencies:     bun:test, ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl

// Moduł zawiera testy pośrednictwa modeli w sytuacjach granicznych czasowo: przekroczenie limitu czasu dostawcy,
// kolejka żądań równoległych z limitem oczekiwania, ograniczony czas wyboru konta, oczekiwanie na odnowienie konta
// oraz zwalnianie kont i miejsc w limitach po błędzie, porzuceniu odpowiedzi i zakończeniu strumienia.

import { afterEach, describe, expect, test } from "bun:test";
import { createHarness, messageJson, messageStream } from "./helpers.ts";
import type { Harness, Recorded } from "./helpers.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const body = { model: "claude-test", max_tokens: 16, messages: [{ role: "user", content: "Cześć" }] };

/** Funkcja buduje bramę testową z jednym użytkownikiem i zwraca jego token dostępu. */
async function setup(env: Record<string, string> = {}): Promise<{ token: string; userId: string }> {
  h = await createHarness(env);
  const user = await h.createUser("ala@example.com");
  return { token: (await h.login("ala@example.com")).access, userId: user.id };
}

/** Funkcja zwraca odpowiedź dostawcy, która nigdy nie nadchodzi, a żądanie kończy się dopiero po sygnale przerwania. */
function neverAnswers(call: Recorded): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    call.signal?.addEventListener("abort", () => reject(call.signal?.reason ?? new Error("przerwano")));
  });
}

/** Funkcja zapisuje plan użytkownika z limitem żądań równoległych równym jeden. */
async function singleSlotPlan(): Promise<void> {
  await h.ctx.stores.plans.save({ name: "standard", description: "", requestsPerMinute: 100, concurrentRequests: 1, dailyTokenLimit: 0, monthlyTokenLimit: 0, allowedModels: [] });
}

describe("limit czasu dostawcy", () => {
  test("brak nagłówków odpowiedzi dostawcy w limicie czasu daje 504, zwalnia konto i miejsce w limicie", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_PROVIDER_TIMEOUT_SECONDS: "1" });
    h.provider.respond = neverAnswers;
    const started = performance.now();
    const response = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    const elapsed = performance.now() - started;
    expect(response.status).toBe(504);
    expect(response.body["type"]).toBe("error");
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(4000);
    expect(h.provider.calls).toHaveLength(1);
    expect(h.ctx.pool.snapshot().inflight).toEqual({});
    expect(h.ctx.clientLimits.state()).toEqual({ inflight: 0, queued: 0 });
    expect(h.ctx.pool.excluded("account-1", "claude-test")).toBe(false);
  });
});

describe("kolejka żądań równoległych", () => {
  test("żądanie czeka w kolejce do upływu limitu oczekiwania, a potem dostaje 429 z Retry-After", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_CLIENT_QUEUE_TIMEOUT_SECONDS: "1", DANACO_API_GATEWAY_CLIENT_QUEUE_MAX: "2" });
    await singleSlotPlan();
    h.provider.respond = () => messageStream();
    const first = await h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body: { ...body, stream: true } });
    const started = performance.now();
    const second = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    const elapsed = performance.now() - started;
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("1");
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(h.ctx.clientLimits.state().queued).toBe(0);
    await first.text();
    expect(h.ctx.clientLimits.state()).toEqual({ inflight: 0, queued: 0 });
  });

  test("oczekujące żądanie jest obsłużone po zakończeniu poprzedniego strumienia", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_CLIENT_QUEUE_TIMEOUT_SECONDS: "5", DANACO_API_GATEWAY_CLIENT_QUEUE_MAX: "2" });
    await singleSlotPlan();
    h.provider.respond = () => messageStream();
    const first = await h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body: { ...body, stream: true } });
    h.provider.respond = () => messageJson();
    const waiting = h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    await Bun.sleep(50);
    expect(h.ctx.clientLimits.state()).toEqual({ inflight: 1, queued: 1 });
    await first.text();
    const second = await waiting;
    expect(second.status).toBe(200);
    await second.text();
    expect(h.ctx.clientLimits.state()).toEqual({ inflight: 0, queued: 0 });
  });

  test("porzucenie odpowiedzi przez klienta zwalnia konto i miejsce w limicie", async () => {
    const { token } = await setup();
    h.provider.respond = () => messageStream();
    const response = await h.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body: { ...body, stream: true } });
    expect(h.ctx.pool.snapshot().inflight).toEqual({ "account-1": 1 });
    expect(h.ctx.clientLimits.state().inflight).toBe(1);
    await response.body?.cancel();
    expect(h.ctx.pool.snapshot().inflight).toEqual({});
    expect(h.ctx.clientLimits.state()).toEqual({ inflight: 0, queued: 0 });
  });
});

describe("czas wyboru konta", () => {
  test("po wyczerpaniu czasu wyboru konta brama odpowiada 429 z Retry-After i nie wysyła żądania do dostawcy", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_ROTATION_MAX_SECONDS: "0" });
    const response = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("1");
    expect(response.body["type"]).toBe("error");
    expect(h.provider.calls).toHaveLength(0);
  });

  test("gdy konto wraca w granicach czasu wyboru, brama czeka na jego odnowienie i ponawia żądanie", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_ROTATION_MAX_SECONDS: "5" });
    h.provider.respond = (_call, index) =>
      index === 0 ? new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } }) : messageJson();
    const started = performance.now();
    const response = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    const elapsed = performance.now() - started;
    expect(response.status).toBe(200);
    expect(h.provider.calls).toHaveLength(2);
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(4000);
    expect(h.ctx.pool.snapshot().inflight).toEqual({});
  });

  test("gdy odnowienie konta wypada po czasie wyboru, brama od razu odpowiada 429 z czasem odnowienia", async () => {
    const { token } = await setup({ DANACO_API_GATEWAY_ROTATION_MAX_SECONDS: "1" });
    h.provider.respond = () => new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "600" } });
    const response = await h.json("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body });
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(500);
    expect(h.provider.calls).toHaveLength(1);
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
