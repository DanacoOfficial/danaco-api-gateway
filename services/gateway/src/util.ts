// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/util.ts
// Responsibility:   Shared helpers: tokens, hashes, constant-time comparison, time and the uniform HTTP error.
// Dependencies:     none
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera drobne narzędzia wspólne dla całej bramy: generowanie losowych tokenów, skróty
// SHA-256, porównanie w stałym czasie, czas w sekundach oraz jednolity błąd HTTP bramy.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Funkcja zwraca bieżący czas w sekundach od epoki uniksowej, zaokrąglony w dół. */
function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** Funkcja zwraca losowy token w kodowaniu base64url z podanym przedrostkiem rodzaju. */
function randomToken(prefix: string, bytes = 32): string {
  return `${prefix}${randomBytes(bytes).toString("base64url")}`;
}

/** Funkcja zwraca skrót SHA-256 tekstu zapisany szesnastkowo. */
function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Funkcja porównuje dwa teksty w stałym czasie i zwraca prawdę tylko dla tekstów identycznych. */
function safeEqual(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

/** Funkcja zwraca nowy identyfikator rekordu w postaci losowego UUID. */
function newId(): string {
  return crypto.randomUUID();
}

/** Funkcja zwraca identyfikator rekordu dziennika uporządkowany rosnąco według czasu zapisu. */
function newOrderedId(): string {
  return `${Date.now().toString(36).padStart(9, "0")}-${randomBytes(6).toString("hex")}`;
}

/** Wyjątek niesie kod stanu HTTP, stabilny kod maszynowy oraz opcjonalne nagłówki i pola dodatkowe. */
class GatewayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;
  readonly headers: Record<string, string>;

  /** Konstruktor zapisuje stan HTTP, kod maszynowy, komunikat oraz dane dodatkowe odpowiedzi. */
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
    super(message);
    this.name = "GatewayError";
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.headers = headers;
  }
}

/** Funkcja buduje odpowiedź JSON z podanym stanem i nagłówkami. */
function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

/** Funkcja buduje odpowiedź z jednolitą kopertą błędu bramy zawierającą kod w polu głównym i w polu `error`. */
function errorResponse(error: GatewayError): Response {
  return jsonResponse(
    error.status,
    { type: "error", error: { type: error.code, code: error.code, message: error.message, ...error.extra }, code: error.code, ...error.extra },
    error.headers,
  );
}

/** Funkcja zwraca wartość zmiennej liczbowej w podanych granicach albo wartość domyślną. */
function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Funkcja zamienia tekst z parametrem zapytania na liczbę całkowitą w granicach albo wartość domyślną. */
function parseIntBounded(text: string | null | undefined, fallback: number, min: number, max: number): number {
  if (text === null || text === undefined || text === "") return fallback;
  const value = Number.parseInt(text, 10);
  return Number.isFinite(value) ? clampNumber(value, min, max) : fallback;
}

export { GatewayError, clampNumber, errorResponse, jsonResponse, newId, newOrderedId, nowSeconds, parseIntBounded, randomToken, safeEqual, sha256Hex };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
