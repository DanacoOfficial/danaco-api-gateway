// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/models/headers.ts
// Responsibility:   Filters request headers sent to the provider and response headers returned to the client.
// Dependencies:     none
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł porządkuje nagłówki żądania kierowanego do dostawcy: usuwa nagłówki wewnętrzne, połączeniowe
// oraz uwierzytelnienie klienta. Moduł filtruje także nagłówki odpowiedzi zwracanej klientowi,
// przepuszczając wyłącznie pozycje z listy dozwolonej i pomijając nagłówki identyfikujące organizację.

/** Stała zawiera nazwy nagłówków sterujących połączeniem, których nie przekazuje się między stronami. */
const CONNECTION_HEADERS: ReadonlySet<string> = new Set(["connection", "proxy-connection", "keep-alive", "upgrade", "te", "trailer", "transfer-encoding"]);

/** Stała zawiera nazwy nagłówków bezwarunkowo usuwanych z żądania kierowanego do dostawcy lub zaplecza. */
const REMOVED_FROM_REQUEST: ReadonlySet<string> = new Set([...CONNECTION_HEADERS, "authorization", "x-api-key", "proxy-authorization", "host", "content-length", "expect", "cookie"]);

/** Funkcja rozstrzyga, czy nazwa nagłówka identyfikuje organizację i dlatego nie może trafić do klienta. */
function organizationHeader(name: string): boolean {
  const lowered = name.toLowerCase();
  return lowered.includes("organization") || lowered.startsWith("anthropic-org") || lowered === "x-organization-id" || lowered === "openai-organization";
}

/** Funkcja zwraca nazwy nagłówków wymienionych w nagłówku `Connection`, które nie mogą być przekazane dalej. */
function connectionListed(headers: Headers): Set<string> {
  const result = new Set<string>();
  const value = headers.get("connection");
  if (value)
    for (const token of value.split(",")) {
      const trimmed = token.trim().toLowerCase();
      if (trimmed) result.add(trimmed);
    }
  return result;
}

/** Funkcja rozstrzyga, czy wartość nagłówka zawiera znak końca wiersza. */
function hasLineBreak(value: string): boolean {
  return value.includes("\r") || value.includes("\n");
}

/** Interfejs zawiera parametry porządkowania nagłówków żądania. */
interface SanitizeOptions {
  stripPrefixes: readonly string[];
  removed: readonly string[];
  userAgent?: string;
}

/** Funkcja zwraca nagłówki żądania bez wewnętrznych, połączeniowych i uwierzytelniających klienta; pozostałe zachowują kolejność. */
function sanitizeRequestHeaders(headers: Headers, options: SanitizeOptions): Headers {
  const prefixes = options.stripPrefixes.map((prefix) => prefix.toLowerCase());
  const removed = new Set(options.removed.map((name) => name.toLowerCase()));
  const listed = connectionListed(headers);
  const result = new Headers();
  headers.forEach((value, name) => {
    const key = name.toLowerCase();
    if (REMOVED_FROM_REQUEST.has(key) || listed.has(key) || removed.has(key) || prefixes.some((prefix) => key.startsWith(prefix))) return;
    if (key === "user-agent" && options.userAgent) return;
    if (hasLineBreak(value)) return;
    result.append(name, value);
  });
  if (options.userAgent) result.set("user-agent", options.userAgent);
  return result;
}

/** Funkcja rozstrzyga, czy nagłówek odpowiedzi znajduje się na liście dozwolonych. */
function allowed(name: string, allowList: readonly string[]): boolean {
  const lowered = name.toLowerCase();
  if (CONNECTION_HEADERS.has(lowered) || lowered === "content-length" || organizationHeader(lowered)) return false;
  for (const pattern of allowList) {
    const entry = pattern.trim().toLowerCase();
    if (entry.endsWith("*") && lowered.startsWith(entry.slice(0, -1))) return true;
    if (lowered === entry) return true;
  }
  return false;
}

/** Funkcja zwraca nagłówki odpowiedzi dla klienta ograniczone do listy dozwolonej; wzorzec zakończony gwiazdką oznacza przedrostek. */
function filterResponseHeaders(headers: Headers, allowList: readonly string[]): Headers {
  const result = new Headers();
  headers.forEach((value, name) => {
    if (allowed(name, allowList) && !hasLineBreak(value)) result.append(name, value);
  });
  return result;
}

export { CONNECTION_HEADERS, REMOVED_FROM_REQUEST, allowed, filterResponseHeaders, organizationHeader, sanitizeRequestHeaders };
export type { SanitizeOptions };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
