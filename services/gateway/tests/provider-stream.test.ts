// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/provider-stream.test.ts
// Responsibility:   Tests of the provider stream time limits (idle gap, no total cap) and of the rejection of unsafe backend paths.
// Dependencies:     bun:test, ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl

// Moduł zawiera testy ograniczeń czasu strumienia odpowiedzi dostawcy: przerwa między fragmentami kończy odpowiedź i zwalnia konto,
// a łączny czas trwania strumienia nie jest ograniczany, dopóki dostawca nadsyła dane. Zawiera też testy odrzucania ścieżek do zaplecz
// z zakodowanymi ukośnikami i kropkami.

import { afterEach, describe, expect, test } from "bun:test";
import { createHarness } from "./helpers.ts";
import type { Harness, Recorded } from "./helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const body = { model: "claude-test", max_tokens: 16, messages: [{ role: "user", content: "Cześć" }] };

/** Funkcja buduje bramę testową z jednym użytkownikiem i zwraca jego token dostępu. */
async function setup(env: Record<string, string> = {}): Promise<string> {
  h = await createHarness(env);
  await h.createUser("ala@example.com");
  return (await h.login("ala@example.com")).access;
}

/** Funkcja buduje odpowiedź SSE: nagłówki od razu, potem `chunks` fragmentów co `gapMs` milisekund; po ostatnim fragmencie strumień się zamyka albo milknie. */
function slowStream(chunks: number, gapMs: number, mode: "close" | "silence"): Response {
  let sent = 0;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    /** Metoda wysyła kolejny fragment po przerwie, a po ostatnim zamyka strumień albo czeka bez końca. */
    async pull(controller) {
      if (sent >= chunks) {
        if (mode === "close") controller.close();
        else await new Promise<void>(() => undefined);
        return;
      }
      if (sent > 0) await Bun.sleep(gapMs);
      sent += 1;
      controller.enqueue(encoder.encode(`data: {"type":"ping","n":${sent}}\n\n`));
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("strumień odpowiedzi dostawcy", () => {
  test("cisza dostawcy dłuższa niż limit przerwy kończy odpowiedź błędem, przerywa żądanie do dostawcy i zwalnia zasoby", async () => {
    const token = await setup({ DANACO_API_GATEWAY_PROVIDER_STREAM_IDLE_TIMEOUT_SECONDS: "1" });
    let seen: Recorded | undefined;
    h!.provider.respond = (call) => {
      seen = call;
      return slowStream(1, 0, "silence");
    };
    const response = await h!.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body: { ...body, stream: true } });
    expect(response.status).toBe(200);
    const started = performance.now();
    await expect(response.text()).rejects.toBeDefined();
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(4000);
    expect(seen?.signal?.aborted).toBe(true);
    expect(h!.ctx.pool.snapshot().inflight).toEqual({});
    expect(h!.ctx.clientLimits.state()).toEqual({ inflight: 0, queued: 0 });
  });

  test("łączny czas strumienia nie jest ograniczony limitem nagłówków, dopóki dostawca nadsyła dane", async () => {
    const token = await setup({ DANACO_API_GATEWAY_PROVIDER_TIMEOUT_SECONDS: "1", DANACO_API_GATEWAY_PROVIDER_STREAM_IDLE_TIMEOUT_SECONDS: "5" });
    h!.provider.respond = () => slowStream(8, 300, "close");
    const started = performance.now();
    const response = await h!.call("POST", "/v1/messages", { headers: { authorization: `Bearer ${token}` }, body: { ...body, stream: true } });
    const text = await response.text();
    const elapsed = performance.now() - started;
    expect(response.status).toBe(200);
    expect(elapsed).toBeGreaterThan(1800);
    expect(text).toContain('"n":8');
    expect(h!.ctx.pool.snapshot().inflight).toEqual({});
  });
});

describe("ścieżki do zaplecz", () => {
  test("ścieżki z zakodowanym ukośnikiem, ukośnikiem wstecznym albo kropką w nazwie są odrzucane, a segmenty kropek normalizuje parser adresu", async () => {
    const token = await setup();
    const headers = { authorization: `Bearer ${token}` };
    for (const path of ["/v1/code/mcp/a%2Fb", "/v1/code/mcp/a%2fb", "/v1/code/mcp/a%5Cb", "/v1/code/mcp/a%2e%2e"]) {
      const response = await h!.json("GET", path, { headers });
      expect(response.status).toBe(404);
    }
    expect(h!.backend.calls).toHaveLength(0);
    const ok = await h!.json("GET", "/v1/code/mcp/tools/list", { headers });
    expect(ok.status).toBe(200);
    expect(h!.backend.calls).toHaveLength(1);
    expect(h!.backend.calls[0]?.url).toContain("/v1/code/mcp/tools/list");
    const normalized = await h!.json("GET", "/v1/code/mcp/x/%2e%2e/y", { headers });
    expect(normalized.status).toBe(200);
    expect(h!.backend.calls[1]?.url.endsWith("/v1/code/mcp/y")).toBe(true);
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
