// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/models/usage.ts
// Responsibility:   Token usage scanning of provider responses and enforcement of plan token limits.
// Dependencies:     ../log.ts, ../store.ts, ../util.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł mierzy zużycie modeli: odczytuje liczniki tokenów z odpowiedzi dostawcy (zwykłej i
// strumieniowej), zapisuje je w dziennym liczniku w bazie danych oraz sprawdza dzienne i miesięczne
// limity planu użytkownika. Sumy bieżące są trzymane w pamięci i odświeżane z bazy w krótkich odstępach.

import type { Logger } from "../log.ts";
import { dayKey } from "../store.ts";
import type { Plan, Stores } from "../store.ts";
import { GatewayError, nowSeconds } from "../util.ts";

/** Interfejs opisuje liczniki tokenów jednego żądania; pola nieznane są pominięte. */
type TokenUsage = Partial<Record<"input" | "output" | "cacheRead" | "cacheCreation", number>>;

/** Stała przypisuje nazwy pól licznika dostawcy do nazw pól wewnętrznych. */
const FIELD_MAP: ReadonlyArray<[source: string, target: keyof TokenUsage]> = [
  ["input_tokens", "input"],
  ["output_tokens", "output"],
  ["cache_read_input_tokens", "cacheRead"],
  ["cache_creation_input_tokens", "cacheCreation"],
];

/** Funkcja rozstrzyga, czy wartość jest nieujemną liczbą całkowitą, czyli poprawnym licznikiem tokenów. */
function countable(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** Funkcja przekształca obiekt `usage` dostawcy na liczniki; zapis cache bez pola zbiorczego jest sumą koszyków. */
function normalizeUsage(raw: Record<string, unknown>): TokenUsage {
  const usage: TokenUsage = {};
  for (const [source, target] of FIELD_MAP) if (countable(raw[source])) usage[target] = raw[source];
  const buckets = raw["cache_creation"];
  if (usage.cacheCreation === undefined && typeof buckets === "object" && buckets !== null) {
    const values = Object.values(buckets as Record<string, unknown>).filter(countable);
    if (values.length > 0) usage.cacheCreation = values.reduce((sum, value) => sum + value, 0);
  }
  return usage;
}

/** Funkcja scala dwa odczyty zużycia, wybierając większą wartość każdego licznika, bo liczniki strumienia są narastające. */
function mergeUsage(base: TokenUsage, next: TokenUsage): TokenUsage {
  const merged: TokenUsage = { ...base };
  for (const key of Object.keys(next) as Array<keyof TokenUsage>) merged[key] = Math.max(merged[key] ?? 0, next[key] ?? 0);
  return merged;
}

/** Klasa odczytuje zużycie z treści odpowiedzi JSON albo ze zdarzeń `message_start` i `message_delta` strumienia SSE. */
class UsageScanner {
  readonly #streaming: boolean;
  readonly #decoder = new TextDecoder();
  #buffer = "";
  readonly #scanLimit: number;
  #scanned = 0;
  #usage: TokenUsage = {};

  /** Konstruktor rozpoznaje tryb strumieniowy po typie treści i zapamiętuje limit odczytywanych bajtów. */
  constructor(contentType: string, scanLimitBytes: number) {
    this.#streaming = contentType.includes("text/event-stream");
    this.#scanLimit = scanLimitBytes;
  }

  /** Metoda przetwarza kolejny fragment treści; odczyt kończy się po przekroczeniu limitu bajtów z konfiguracji. */
  push(chunk: Uint8Array): void {
    if (this.#scanned > this.#scanLimit) return;
    this.#scanned += chunk.byteLength;
    this.#buffer += this.#decoder.decode(chunk, { stream: true });
    if (!this.#streaming) return;
    const lines = this.#buffer.split("\n");
    this.#buffer = lines.pop() ?? "";
    for (const line of lines) if (line.startsWith("data:")) this.#event(line.slice(5).trim());
  }

  /** Metoda odczytuje licznik z jednego zdarzenia strumienia SSE; zdarzenie niepoprawne jest pomijane. */
  #event(text: string): void {
    let data: { type?: string; message?: { usage?: Record<string, unknown> }; usage?: Record<string, unknown> };
    try {
      data = JSON.parse(text) as typeof data;
    } catch {
      return;
    }
    if (data.type === "message_start" && data.message?.usage) this.#usage = mergeUsage(this.#usage, normalizeUsage(data.message.usage));
    if (data.type === "message_delta" && data.usage) this.#usage = mergeUsage(this.#usage, normalizeUsage(data.usage));
  }

  /** Metoda zwraca odczytane liczniki albo `undefined`, gdy odpowiedź nie zawierała danych o zużyciu. */
  result(): TokenUsage | undefined {
    if (this.#streaming) return Object.keys(this.#usage).length > 0 ? this.#usage : undefined;
    try {
      const data = JSON.parse(this.#buffer) as { usage?: Record<string, unknown> };
      const usage = data.usage ? normalizeUsage(data.usage) : {};
      return Object.keys(usage).length > 0 ? usage : undefined;
    } catch {
      return undefined;
    }
  }
}

/** Interfejs opisuje sumy tokenów użytkownika za bieżący dzień i miesiąc oraz chwilę ich odczytu z bazy. */
interface Totals {
  day: string;
  month: string;
  dayTokens: number;
  monthTokens: number;
  loadedAt: number;
}

/** Klasa zapisuje zużycie w bazie danych i egzekwuje dzienne oraz miesięczne limity tokenów z planu użytkownika. */
class UsageMeter {
  readonly #stores: Stores;
  readonly #log: Logger;
  readonly #cacheSeconds: number;
  readonly #totals = new Map<string, Totals>();

  /** Konstruktor zapamiętuje magazyny, dziennik i czas ważności sum trzymanych w pamięci. */
  constructor(stores: Stores, log: Logger, cacheSeconds: number) {
    this.#stores = stores;
    this.#log = log;
    this.#cacheSeconds = cacheSeconds;
  }

  /** Metoda odczytuje sumy tokenów użytkownika z pamięci albo z bazy, gdy wpis wygasł. */
  async #load(userId: string): Promise<Totals> {
    const now = nowSeconds();
    const day = dayKey(now);
    const month = day.slice(0, 7);
    const cached = this.#totals.get(userId);
    if (cached && cached.day === day && now - cached.loadedAt < this.#cacheSeconds) return cached;
    const totals: Totals = {
      day,
      month,
      dayTokens: await this.#stores.usage.tokensFor(userId, day),
      monthTokens: await this.#stores.usage.tokensFor(userId, month),
      loadedAt: now,
    };
    this.#totals.set(userId, totals);
    return totals;
  }

  /** Metoda usuwa z pamięci sumy, których czas ważności minął albo dotyczą poprzedniego dnia, i zwraca liczbę usuniętych wpisów. */
  sweep(): number {
    const now = nowSeconds();
    const day = dayKey(now);
    let removed = 0;
    for (const [userId, totals] of this.#totals) {
      if (totals.day === day && now - totals.loadedAt < this.#cacheSeconds) continue;
      this.#totals.delete(userId);
      removed += 1;
    }
    return removed;
  }

  /** Metoda zwraca liczbę użytkowników z sumami w pamięci; służy diagnostyce i testom. */
  size(): number {
    return this.#totals.size;
  }

  /** Metoda zapisuje zużycie jednego żądania i zwiększa sumy bieżące; błąd zapisu jest odnotowywany w dzienniku. */
  async record(userId: string, account: string, model: string, usage: TokenUsage | undefined): Promise<void> {
    const added = (usage?.input ?? 0) + (usage?.output ?? 0);
    const cached = this.#totals.get(userId);
    if (cached) {
      cached.dayTokens += added;
      cached.monthTokens += added;
    }
    try {
      await this.#stores.usage.add({ userId, account, model, usage });
    } catch (error) {
      this.#log.error("usage_write_failed", { user_id: userId, error: (error as Error).message });
    }
  }

  /** Metoda zgłasza błąd 429 z kodem `rate_limit_error`, gdy użytkownik wyczerpał dzienny albo miesięczny limit tokenów planu. */
  async enforce(userId: string, plan: Plan): Promise<void> {
    if (plan.dailyTokenLimit <= 0 && plan.monthlyTokenLimit <= 0) return;
    const totals = await this.#load(userId);
    const now = new Date();
    if (plan.dailyTokenLimit > 0 && totals.dayTokens >= plan.dailyTokenLimit) {
      const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) / 1000;
      throw new GatewayError(429, "usage_limit_reached", `Dzienny limit zużycia planu ${plan.name} (${plan.dailyTokenLimit} tokenów) został wyczerpany`, { limit: "daily" }, { "retry-after": String(Math.max(1, Math.ceil(next - nowSeconds()))) });
    }
    if (plan.monthlyTokenLimit > 0 && totals.monthTokens >= plan.monthlyTokenLimit) {
      const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000;
      throw new GatewayError(429, "usage_limit_reached", `Miesięczny limit zużycia planu ${plan.name} (${plan.monthlyTokenLimit} tokenów) został wyczerpany`, { limit: "monthly" }, { "retry-after": String(Math.max(1, Math.ceil(next - nowSeconds()))) });
    }
  }

  /** Metoda zwraca bieżące sumy tokenów użytkownika z dnia i miesiąca. */
  async totalsFor(userId: string): Promise<{ day: number; month: number }> {
    const totals = await this.#load(userId);
    return { day: totals.dayTokens, month: totals.monthTokens };
  }
}

export { UsageMeter, UsageScanner, mergeUsage, normalizeUsage };
export type { TokenUsage };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
