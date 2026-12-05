// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/models/account-limits.ts
// Responsibility:   Provider account limit state evaluated from provider responses.
// Dependencies:     ./exclusion.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł mierzy zużycie limitów poszczególnych kont dostawcy na podstawie nagłówków odpowiedzi i
// utrzymuje ich bieżący stan. Wynik pomiaru służy do równoważenia wyboru konta oraz do prezentacji
// zużycia okien limitów w interfejsie administracyjnym.

import { ACCOUNT_WINDOWS, RATELIMIT_PREFIX, modelScopedRejection, ratelimitWindows, usageConfirmed, usingOverage } from "./exclusion.ts";
import type { LowerHeaders } from "./exclusion.ts";

/** Typ wylicza stan konta wyprowadzony z odpowiedzi dostawcy; stan `error` jest przejściowy i nie jest zapamiętywany. */
type AccountState = "ok" | "limited" | "replace" | "denied" | "error";

/** Interfejs opisuje pojedyncze okno limitu: zużycie, termin odnowienia w sekundach epoki oraz status. */
interface WindowEntry {
  utilization?: number;
  reset?: number;
  status?: string;
}

/** Interfejs opisuje limit dotyczący pojedynczego modelu. */
interface ModelLimit {
  http: number;
  reset: number | null;
  checked_at: number;
}

/** Interfejs opisuje wpis stanu konta; terminy są wyrażone w sekundach epoki. */
interface AccountEntry {
  http?: number;
  checked_at: number;
  state?: AccountState;
  error?: string;
  detail?: string;
  util_5h?: number | null;
  util_7d?: number | null;
  reset_5h?: number | null;
  reset_7d?: number | null;
  claim?: string | null;
  windows?: Record<string, WindowEntry>;
  reset?: number | null;
  source?: string;
  model_limits?: Record<string, ModelLimit>;
  overage?: boolean;
}

/** Funkcja czyta ułamek z nagłówka i zaokrągla go do czterech miejsc po przecinku albo zwraca `null`. */
function fraction(headers: LowerHeaders, name: string): number | null {
  const value = Number.parseFloat(headers[RATELIMIT_PREFIX + name] ?? "");
  return Number.isFinite(value) ? Math.round(value * 10000) / 10000 : null;
}

/** Funkcja czyta czas epoki z nagłówka albo zwraca `null`. */
function epoch(headers: LowerHeaders, name: string): number | null {
  const value = Number.parseFloat(headers[RATELIMIT_PREFIX + name] ?? "");
  return Number.isFinite(value) ? Math.trunc(value) : null;
}

/** Funkcja wylicza wpis stanu konta z odpowiedzi dostawcy; kody 400 i 5xx dają stan `error`. */
function evaluateResponse(status: number, headers: LowerHeaders, now: number, replaceCodes: readonly number[] = [401, 403], error: readonly [string, string] = ["", ""]): AccountEntry {
  const entry: AccountEntry = { http: status, checked_at: Math.trunc(now) };
  if (error[0] || error[1]) entry.error = `${error[0]}: ${error[1]}`.replace(/^[: ]+|[: ]+$/g, "");
  if (replaceCodes.includes(status)) {
    const organization = error[0] === "permission_error" && error[1].toLowerCase().includes("organization");
    entry.state = organization ? "denied" : error[0] === "permission_error" ? "error" : "replace";
    return entry;
  }
  const windows: Record<string, WindowEntry> = {};
  for (const [name, window] of ratelimitWindows(headers)) {
    const copy: WindowEntry = {};
    if (window.utilization !== undefined) copy.utilization = Math.round(window.utilization * 10000) / 10000;
    if (window.reset !== undefined) copy.reset = Math.trunc(window.reset);
    if (window.status !== undefined) copy.status = window.status;
    windows[name] = copy;
  }
  Object.assign(entry, {
    util_5h: fraction(headers, "5h-utilization"),
    util_7d: fraction(headers, "7d-utilization"),
    reset_5h: epoch(headers, "5h-reset"),
    reset_7d: epoch(headers, "7d-reset"),
    claim: headers[RATELIMIT_PREFIX + "representative-claim"] ?? null,
    windows,
    ...(usingOverage(headers) && { overage: true }),
  });
  const rejected = Object.values(windows).filter((window) => window.status === "rejected");
  const overall = (headers[RATELIMIT_PREFIX + "status"] ?? "").toLowerCase() === "rejected";
  if (status === 429 || rejected.length > 0 || overall) {
    entry.state = "limited";
    const resets = rejected.map((window) => window.reset).filter((reset): reset is number => Boolean(reset));
    let renewal = resets.length > 0 ? Math.max(...resets) : epoch(headers, "reset");
    const retry = headers["retry-after"] ?? "";
    if (renewal === null && /^\d+$/.test(retry)) renewal = Math.trunc(now) + Number(retry);
    entry.reset = renewal;
  } else if (status === 200) {
    entry.state = "ok";
    entry.reset = epoch(headers, "reset");
  } else {
    entry.state = "error";
    entry.detail = `http_${status}`;
  }
  return entry;
}

/** Funkcja zwraca zużycie konta jako maksimum z okien 5h i 7d; okno po terminie odnowienia ma zużycie zero. */
function utilization(entry: AccountEntry, now: number): number | undefined {
  const windows: Record<string, WindowEntry> = {};
  for (const [name, window] of Object.entries(entry.windows ?? {})) if (ACCOUNT_WINDOWS.includes(name)) windows[name] = window;
  for (const name of ACCOUNT_WINDOWS) {
    const value = name === "5h" ? entry.util_5h : entry.util_7d;
    const reset = name === "5h" ? entry.reset_5h : entry.reset_7d;
    if (value !== undefined && value !== null && !(name in windows)) windows[name] = reset === null || reset === undefined ? { utilization: value } : { utilization: value, reset };
  }
  const values: number[] = [];
  for (const window of Object.values(windows)) {
    if (window.utilization === undefined) continue;
    values.push(window.reset !== undefined && window.reset <= now ? 0 : window.utilization);
  }
  return values.length > 0 ? Math.max(...values) : undefined;
}

/**
 * Klasa prowadzi stan limitów kont wyłącznie z odpowiedzi na żądania użytkowników. Brama nie wysyła
 * zapytań kontrolnych, ponieważ odpowiedź 401 albo 403 wyklucza konto dla wszystkich użytkowników.
 */
class AccountLimitsState {
  readonly #replaceCodes: readonly number[];
  readonly #modelLimitsMax: number;
  readonly #clock: () => number;
  readonly #accounts = new Map<string, AccountEntry>();

  /** Konstruktor zapamiętuje listę kodów blokujących konto bezterminowo oraz zegar w sekundach. */
  constructor(replaceCodes: readonly number[], modelLimitsMax: number, clock: () => number = () => Date.now() / 1000) {
    this.#modelLimitsMax = modelLimitsMax;
    this.#replaceCodes = replaceCodes;
    this.#clock = clock;
  }

  /** Metoda zapisuje odpowiedź dostawcy; odrzucenie dotyczące tylko modelu trafia do `model_limits` i nie zmienia stanu konta. */
  recordResponse(account: string | undefined, status: number, headers: LowerHeaders, source: string, model?: string | null, error: readonly [string, string] = ["", ""]): AccountEntry | undefined {
    if (!account) return undefined;
    const now = this.#clock();
    let entry = evaluateResponse(status, headers, now, this.#replaceCodes, error);
    if (entry.state === "error") return undefined;
    entry.source = source;
    const noUsage = !usageConfirmed(headers);
    const modelOnly = Boolean(model && model !== "-") && entry.state === "limited" && (noUsage || modelScopedRejection(headers));
    const old = this.#accounts.get(account);
    const limits: Record<string, ModelLimit> = {};
    for (const [name, limit] of Object.entries(old?.model_limits ?? {})) if (name !== model && (limit.reset ?? 0) > now) limits[name] = limit;
    if (modelOnly && model) {
      limits[model] = { http: status, reset: entry.reset ?? null, checked_at: entry.checked_at };
      const surplus = Object.keys(limits).length - this.#modelLimitsMax;
      if (surplus > 0)
        for (const [name] of Object.entries(limits)
          .filter(([name]) => name !== model)
          .sort((a, b) => (a[1].reset ?? 0) - (b[1].reset ?? 0))
          .slice(0, surplus))
          delete limits[name];
      if (noUsage) entry = old ? { ...old, model_limits: limits } : { checked_at: 0, source, model_limits: limits };
      else {
        entry.state = "ok";
        entry.model_limits = limits;
        delete entry.reset;
      }
    } else if (Object.keys(limits).length > 0) entry.model_limits = limits;
    this.#accounts.set(account, entry);
    return entry;
  }

  /** Metoda rozstrzyga, czy ostatnia odpowiedź konta była rozliczona ponad limit. */
  usingOverage(account: string): boolean {
    return this.#accounts.get(account)?.overage === true;
  }

  /** Metoda usuwa zapamiętany stan limitów konta. */
  forget(account: string): void {
    this.#accounts.delete(account);
  }

  /** Metoda zwraca bieżące zużycie każdego konta wyznaczone z jego okien limitów. */
  utilizations(): Record<string, number | undefined> {
    const now = this.#clock();
    const result: Record<string, number | undefined> = {};
    for (const [account, entry] of this.#accounts) result[account] = utilization(entry, now);
    return result;
  }

  /** Metoda zwraca zużycie okien 5h i 7d konta; okno po odnowieniu ma wartość zero. */
  usageWindow(account: string): { "5h": number | null; "7d": number | null } {
    const entry = this.#accounts.get(account);
    const now = this.#clock();
    /** Funkcja zwraca bieżące zużycie okna albo zero, gdy okno zostało odnowione. */
    const value = (util: number | null | undefined, reset: number | null | undefined): number | null =>
      util === undefined || util === null ? null : reset !== undefined && reset !== null && reset <= now ? 0 : util;
    return { "5h": value(entry?.util_5h, entry?.reset_5h), "7d": value(entry?.util_7d, entry?.reset_7d) };
  }

  /** Metoda zwraca liczbę kont i łączną liczbę limitów modeli w pamięci; służy diagnostyce i testom. */
  sizes(): { accounts: number; modelLimits: number } {
    let modelLimits = 0;
    for (const entry of this.#accounts.values()) modelLimits += Object.keys(entry.model_limits ?? {}).length;
    return { accounts: this.#accounts.size, modelLimits };
  }

  /** Metoda zwraca niezależną kopię stanu wszystkich kont. */
  snapshot(): Record<string, AccountEntry> {
    return Object.fromEntries([...this.#accounts].map(([account, entry]) => [account, structuredClone(entry)]));
  }
}

export { AccountLimitsState, evaluateResponse, utilization };
export type { AccountEntry, AccountState, ModelLimit, WindowEntry };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
