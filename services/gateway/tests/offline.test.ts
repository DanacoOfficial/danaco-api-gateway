// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/offline.test.ts
// Responsibility:   Tests that the test run has no network access and that the default gateway functions do not bypass the guard.
// Dependencies:     bun:test, ./offline.ts, ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl

// Moduł zawiera testy blokady sieci: globalny `fetch` zgłasza błąd, a kontekst i broker bez podstawionego dostawcy
// nie wysyłają żądań w świat, tylko kończą je błędem blokady i zwalniają konto z puli.

import { describe, expect, test } from "bun:test";
import { createContext } from "../src/context.ts";
import { silentLogger } from "../src/log.ts";
import { NetworkBlockedError } from "./offline.ts";
import { testConfig } from "./helpers.ts";

describe("blokada sieci w testach", () => {
  test("globalny fetch zgłasza błąd zamiast łączyć się z adresem", async () => {
    await expect(fetch("http://backend.example.com/path")).rejects.toBeInstanceOf(NetworkBlockedError);
    await expect(fetch(new URL("http://backend.example.com/"))).rejects.toThrow("zablokowane");
  });

  test("kontekst bez podstawionej funkcji sieciowej nie dociera do dostawcy", async () => {
    const config = testConfig({ DANACO_API_GATEWAY_DATABASE_URL: "sqlite::memory:" });
    const ctx = await createContext(config, { log: silentLogger() });
    try {
      await expect(ctx.backendFetch("http://backend.example.com/", {})).rejects.toBeInstanceOf(NetworkBlockedError);
    } finally {
      await ctx.close();
    }
  });

  test("broker bez podstawionego dostawcy zgłasza blokadę sieci i zwalnia konto w puli", async () => {
    const ctx = await createContext(testConfig({ DANACO_API_GATEWAY_DATABASE_URL: "sqlite::memory:" }), { log: silentLogger() });
    try {
      await ctx.registry.add({ name: "account-1", kind: "apiKey", credential: { apiKey: "sk-ant-test-one" } });
      const request = { method: "POST", path: "/v1/messages", headers: new Headers(), body: new TextEncoder().encode('{"model":"claude-test"}'), userId: "u" };
      await expect(ctx.broker.forward(request)).rejects.toBeInstanceOf(NetworkBlockedError);
      expect(ctx.pool.snapshot().inflight).toEqual({});
    } finally {
      await ctx.close();
    }
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
