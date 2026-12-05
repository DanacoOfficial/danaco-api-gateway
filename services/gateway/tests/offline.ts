// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/offline.ts
// Responsibility:   Preload of the tests: blocks network access so that no test reaches a running gateway or an external network.
// Dependencies:     bun:test
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl

// Moduł jest ładowany przed każdym testem (`bunfig.toml`). Zastępuje globalną funkcję `fetch` funkcją zgłaszającą błąd,
// więc test, który pominąłby podstawionego dostawcę albo zaplecze, nie połączy się z działającą bramą ani z siecią.

/** Wyjątek zgłaszany przy każdej próbie połączenia sieciowego w teście. */
class NetworkBlockedError extends Error {
  /** Konstruktor zapisuje adres, z którym test próbował się połączyć. */
  constructor(target: string) {
    super(`Połączenie sieciowe jest zablokowane w testach: ${target}`);
    this.name = "NetworkBlockedError";
  }
}

/** Funkcja zastępcza `fetch`: nie wykonuje połączenia, tylko zgłasza błąd z adresem docelowym. */
const blockedFetch = ((input: unknown): Promise<Response> => {
  const target = typeof input === "string" ? input : input instanceof URL ? input.href : input instanceof Request ? input.url : String(input);
  return Promise.reject(new NetworkBlockedError(target));
}) as unknown as typeof fetch;

globalThis.fetch = blockedFetch;

export { NetworkBlockedError };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
