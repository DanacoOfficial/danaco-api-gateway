// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/models/pool.ts
// Responsibility:   Provider account pool: exclusions, requests in flight, main session pins and selection order.
// Dependencies:     ./exclusion.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł utrzymuje pulę kont dostawcy: blokady kont, liczbę żądań w toku, przypisania sesji głównych
// do kont oraz kolejność wyboru konta wyznaczaną z równoważenia zużycia i rezerwy dla sesji głównych.
// Listę dostępnych kont dostarcza zależność podana w konfiguracji puli.

import { INFINITY, exclusionFor } from "./exclusion.ts";
import type { Exclusion, ExclusionKind, LowerHeaders } from "./exclusion.ts";

/** Typ wylicza rolę żądania: sesja główna albo praca w tle. */
type RequestRole = "main" | "background";

/** Interfejs zawiera ustawienia puli kont. */
interface PoolSettings {
  balanceInflightWeight: number;
  mainSessionReserveThreshold: number;
  mainSessionReserveMaxShare: number;
  mainSessionIdleSeconds: number;
  mainSessionMaxPins: number;
  replaceStatusCodes: readonly number[];
  unknownResetInitialSeconds: number;
  unknownResetMaxSeconds: number;
  exclusionMaxSeconds: number;
  sessionScanBytes: number;
}

/** Interfejs opisuje zależności puli: źródło nazw kont oraz opcjonalne źródło czasu w sekundach. */
interface PoolDependencies {
  accounts: () => string[];
  clock?: () => number;
}

/** Typ opisuje zużycie okien limitów po nazwie konta w zakresie od zera do jedności. */
type Utilizations = Readonly<Record<string, number | undefined>>;

/** Interfejs opisuje jedną blokadę w migawce puli. */
interface ExclusionView {
  account: string;
  model: string | null;
  kind: ExclusionKind;
  window: string | null;
  until: number | null;
}

/** Interfejs opisuje migawkę stanu puli dla widoku administratora. */
interface PoolSnapshot {
  exclusions: ExclusionView[];
  inflight: Record<string, number>;
  mainSessions: Record<string, string>;
}

/** Wzorzec wyszukuje identyfikator sesji w początku treści żądania (pole `metadata.user_id`). */
const SESSION_BODY_PATTERN = /_session_([0-9a-fA-F-]{8,64})/;
/** Wzorzec sprawdza poprawność identyfikatora sesji przekazanego w nagłówku. */
const SESSION_VALUE_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** Funkcja zwraca identyfikator sesji z nagłówka klienta albo z pola `metadata.user_id` treści żądania. */
function requestSession(headers: LowerHeaders, body: Uint8Array | undefined, scanBytes: number): string | undefined {
  const value = (headers["x-danaco-session-id"] ?? headers["x-claude-code-session-id"] ?? "").trim();
  if (SESSION_VALUE_PATTERN.test(value)) return value;
  if (!body) return undefined;
  const head = Buffer.from(body.subarray(0, scanBytes)).toString("latin1");
  return SESSION_BODY_PATTERN.exec(head)?.[1];
}

/** Funkcja porównuje dwie krotki liczb leksykograficznie i zwraca -1, 0 albo 1. */
function compareTuples(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a < b) return -1;
    if (a > b) return 1;
  }
  return 0;
}

/** Funkcja zwraca numer z nazwy konta `account-N` albo nieskończoność dla innej nazwy. */
function accountNumber(name: string): number {
  const match = /^account-([1-9][0-9]{0,2})$/.exec(name);
  return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
}

/** Funkcja porównuje nazwy kont: najpierw numer z nazwy `account-N`, następnie nazwa alfabetycznie. */
function compareAccounts(left: string, right: string): number {
  const byNumber = accountNumber(left) - accountNumber(right);
  if (byNumber !== 0 && !Number.isNaN(byNumber)) return byNumber < 0 ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Funkcja buduje klucz blokady z nazwy konta i modelu (pusty model oznacza całe konto). */
function exclusionKey(account: string, model: string): string {
  return account + "\u0000" + model;
}

/** Funkcja zwraca pozycję konta na uporządkowanej liście kont. */
function accountRank(accounts: readonly string[], name: string): number {
  return accounts.indexOf(name);
}

/** Klasa przechowuje stan kont dostawcy: blokady, trwające żądania, przypisania sesji głównych i kolejność wyboru. */
class AccountPool {
  readonly #settings: PoolSettings;
  readonly #source: () => string[];
  readonly #clock: () => number;
  readonly #exclusions = new Map<string, Exclusion & { account: string }>();
  readonly #unknownCounts = new Map<string, number>();
  readonly #inflight = new Map<string, number>();
  #mainPins = new Map<string, [account: string, at: number]>();
  readonly #lastAssigned = new Map<string, number>();

  /** Konstruktor zapamiętuje źródło nazw kont, zegar w sekundach i ustawienia puli. */
  constructor(dependencies: PoolDependencies, settings: PoolSettings) {
    this.#source = dependencies.accounts;
    this.#clock = dependencies.clock ?? (() => Date.now() / 1000);
    this.#settings = settings;
  }

  /** Metoda zwraca nazwy wszystkich dostępnych kont uporządkowane według reguły porównania kont. */
  accounts(): string[] {
    return [...this.#source()].sort(compareAccounts);
  }

  /** Metoda zwraca najdalszy termin blokady konta dla modelu (blokada całego konta albo modelu) albo zero. */
  #until(account: string, model: string | null | undefined, now: number): number {
    let result = 0;
    for (const scope of ["", model ?? ""]) {
      const found = this.#exclusions.get(exclusionKey(account, scope));
      if (found && found.until > now) result = Math.max(result, found.until);
    }
    return result;
  }

  /** Metoda rozstrzyga, czy konto jest w danej chwili zablokowane dla wskazanego modelu. */
  excluded(account: string, model?: string | null): boolean {
    return this.#until(account, model, this.#clock()) > 0;
  }

  /** Metoda zapisuje blokadę konta, utrzymując dla danego klucza blokadę o najdalszym terminie albo zmienionym rodzaju. */
  exclude(account: string, exclusion: Exclusion): Exclusion {
    if (!exclusion.since) exclusion.since = this.#clock();
    const key = exclusionKey(account, exclusion.model);
    const current = this.#exclusions.get(key);
    if (!current || current.until < exclusion.until || current.kind !== exclusion.kind) this.#exclusions.set(key, { ...exclusion, account });
    if (exclusion.kind === "unknown") this.#unknownCounts.set(account, (this.#unknownCounts.get(account) ?? 0) + 1);
    return this.#exclusions.get(key) ?? exclusion;
  }

  /** Metoda wyklucza konto po odrzuceniu żądania przez dostawcę i zwraca obowiązującą blokadę. */
  reject(account: string, status: number, headers: LowerHeaders, model: string | null | undefined, error: readonly [type: string, message: string] = ["", ""]): Exclusion {
    const exclusion = exclusionFor(status, headers, this.#clock(), model, this.#unknownCounts.get(account) ?? 0, {
      replaceCodes: this.#settings.replaceStatusCodes,
      unknownInitialSeconds: this.#settings.unknownResetInitialSeconds,
      unknownMaxSeconds: this.#settings.unknownResetMaxSeconds,
      maxSeconds: this.#settings.exclusionMaxSeconds,
      errorType: error[0],
      errorMessage: error[1],
    });
    return this.exclude(account, exclusion);
  }

  /** Metoda odtwarza blokadę konta z zapisanego stanu po ponownym uruchomieniu. */
  restore(account: string, until: number, kind: ExclusionKind, window: string | null = null, model = "", since = 0): void {
    const permanent = kind === "replace" || kind === "denied";
    if (!permanent && until <= this.#clock()) return;
    this.exclude(account, { until: permanent ? INFINITY : until, kind, model, window, reason: "exclusion restored from the saved state", since });
  }

  /** Metoda zdejmuje wszystkie blokady konta i zeruje licznik jego blokad nieznanych. */
  clear(account: string): Exclusion[] {
    const removed: Exclusion[] = [];
    for (const [key, value] of [...this.#exclusions]) {
      if (value.account !== account) continue;
      removed.push(value);
      this.#exclusions.delete(key);
    }
    this.#unknownCounts.delete(account);
    return removed;
  }

  /** Metoda zdejmuje blokady, których termin minął, i zwraca je wraz z nazwami kont. */
  expire(): Array<[account: string, exclusion: Exclusion]> {
    const now = this.#clock();
    const gone: Array<[string, Exclusion]> = [];
    for (const [key, value] of [...this.#exclusions]) {
      if (value.until > now) continue;
      gone.push([value.account, value]);
      this.#exclusions.delete(key);
    }
    this.#activePins(now);
    const live = new Set(this.#source());
    for (const account of [...this.#lastAssigned.keys()]) if (!live.has(account)) this.#lastAssigned.delete(account);
    for (const account of [...this.#unknownCounts.keys()]) if (!live.has(account)) this.#unknownCounts.delete(account);
    return gone;
  }

  /** Metoda zwraca blokady uporządkowane według konta i modelu. */
  #sortedExclusions(): Array<Exclusion & { account: string }> {
    return [...this.#exclusions.values()].sort((a, b) => (a.account === b.account ? (a.model < b.model ? -1 : a.model > b.model ? 1 : 0) : a.account < b.account ? -1 : 1));
  }

  /** Metoda zwraca najbliższy skończony termin końca blokady dla modelu albo `undefined`. */
  nextReturn(model: string | null | undefined, accounts?: readonly string[]): number | undefined {
    const now = this.#clock();
    const names = accounts ?? this.accounts();
    const finite = names.map((name) => this.#until(name, model, now)).filter((term) => term > 0 && term < INFINITY);
    return finite.length > 0 ? Math.min(...finite) : undefined;
  }

  /** Metoda zwraca migawkę stanu puli: blokady, trwające żądania i przypisania sesji głównych. */
  snapshot(): PoolSnapshot {
    const now = this.#clock();
    const inflight: Record<string, number> = {};
    for (const [name, count] of this.#inflight) inflight[name] = count;
    const mainSessions: Record<string, string> = {};
    for (const [session, [account, at]] of this.#mainPins) if (now - at < this.#settings.mainSessionIdleSeconds) mainSessions[session] = account;
    return {
      exclusions: this.#sortedExclusions()
        .filter((value) => value.until > now)
        .map((value) => ({ account: value.account, model: value.model || null, kind: value.kind, window: value.window, until: value.until === INFINITY ? null : Math.trunc(value.until) })),
      inflight,
      mainSessions,
    };
  }

  /** Metoda zwiększa licznik żądań w toku dla konta. */
  acquire(account: string): void {
    this.#inflight.set(account, (this.#inflight.get(account) ?? 0) + 1);
  }

  /** Metoda zmniejsza licznik żądań w toku dla konta. */
  release(account: string): void {
    const count = (this.#inflight.get(account) ?? 0) - 1;
    if (count > 0) this.#inflight.set(account, count);
    else this.#inflight.delete(account);
  }

  /** Metoda usuwa przypisania sesji głównych nieaktywnych dłużej niż dopuszczalny czas i zwraca pozostałe. */
  #activePins(now: number): Map<string, [string, number]> {
    const kept = new Map<string, [string, number]>();
    for (const [session, pin] of this.#mainPins) if (now - pin[1] < this.#settings.mainSessionIdleSeconds) kept.set(session, pin);
    this.#mainPins = kept;
    return kept;
  }

  /** Metoda zwraca wynik równoważenia konta: zużycie okien limitów powiększone o ważone żądania w toku. */
  #score(account: string, utilizations: Utilizations): number {
    return (utilizations[account] || 0) + (this.#inflight.get(account) ?? 0) * this.#settings.balanceInflightWeight;
  }

  /** Metoda wyznacza konta zarezerwowane dla sesji głównych w granicach dopuszczalnego udziału puli. */
  #reserve(accounts: readonly string[], utilizations: Utilizations, now: number): Set<string> {
    const pins = new Map<string, number>();
    for (const [account] of this.#activePins(now).values()) if (accounts.includes(account)) pins.set(account, (pins.get(account) ?? 0) + 1);
    const cap = Math.floor(accounts.length * this.#settings.mainSessionReserveMaxShare);
    const ranked = [...pins.keys()].sort((a, b) =>
      compareTuples([-(pins.get(a) ?? 0), -this.#score(a, utilizations), accountRank(accounts, a)], [-(pins.get(b) ?? 0), -this.#score(b, utilizations), accountRank(accounts, b)]),
    );
    return new Set(ranked.slice(0, cap));
  }

  /** Metoda zwraca konta dostępne dla żądania w kolejności wyboru, bez zablokowanych i już użytych. */
  order(role: RequestRole, session: string | undefined, model: string | null | undefined, utilizations: Utilizations = {}, tried: ReadonlySet<string> = new Set()): string[] {
    const all = this.accounts();
    const now = this.#clock();
    const free = all.filter((name) => !tried.has(name) && this.#until(name, model, now) === 0);
    if (free.length === 0) return [];
    /** Funkcja zwraca klucz porównania kont: wynik równoważenia, zużycie, czas ostatniego przydziału i pozycję. */
    const key = (name: string): number[] => [this.#score(name, utilizations), -(1 - (utilizations[name] || 0)), this.#lastAssigned.get(name) ?? 0, accountRank(all, name)];
    const reserve = this.#reserve(all, utilizations, now);
    if (role === "main" && session) {
      const pinned = this.#activePins(now).get(session);
      const counts = new Map<string, number>();
      for (const [account] of this.#mainPins.values()) counts.set(account, (counts.get(account) ?? 0) + 1);
      const first = pinned && free.includes(pinned[0]) ? [pinned[0]] : [];
      const rest = free
        .filter((name) => !first.includes(name))
        .sort((a, b) =>
          compareTuples(
            [Number(this.#score(a, utilizations) >= this.#settings.mainSessionReserveThreshold), counts.get(a) ?? 0, ...key(a)],
            [Number(this.#score(b, utilizations) >= this.#settings.mainSessionReserveThreshold), counts.get(b) ?? 0, ...key(b)],
          ),
        );
      return [...first, ...rest];
    }
    if (role === "main") return [...free].sort((a, b) => compareTuples(key(a), key(b)));
    const primary = free.filter((name) => !reserve.has(name) && this.#score(name, utilizations) < this.#settings.mainSessionReserveThreshold);
    const secondary = free.filter((name) => !primary.includes(name)).sort((a, b) => compareTuples(key(a), key(b)));
    return [...primary.sort((a, b) => compareTuples(key(a), key(b))), ...secondary];
  }

  /** Metoda wybiera pierwsze konto z uporządkowanej listy kandydatów i odnotowuje chwilę przydziału. */
  pick(role: RequestRole, session: string | undefined, model: string | null | undefined, utilizations: Utilizations = {}, tried: ReadonlySet<string> = new Set()): string | undefined {
    const first = this.order(role, session, model, utilizations, tried)[0];
    if (first === undefined) return undefined;
    this.#lastAssigned.set(first, this.#clock());
    return first;
  }

  /** Metoda odnotowuje przyjęcie żądania przez konto: zeruje licznik blokad nieznanych i przypisuje sesję główną do konta. */
  accepted(account: string, role: RequestRole, session: string | undefined): void {
    this.#unknownCounts.delete(account);
    if (role === "main" && session) {
      this.#mainPins.set(session, [account, this.#clock()]);
      if (this.#mainPins.size > this.#settings.mainSessionMaxPins) this.#trimPins();
    }
  }

  /** Metoda usuwa przypisania najdawniej aktywnych sesji głównych, aż liczba przypisań zmieści się w granicy z konfiguracji. */
  #trimPins(): void {
    const oldest = [...this.#mainPins].sort((a, b) => a[1][1] - b[1][1]);
    for (const [session] of oldest) {
      if (this.#mainPins.size <= this.#settings.mainSessionMaxPins) break;
      this.#mainPins.delete(session);
    }
  }

  /** Metoda zwraca liczbę wpisów w każdej strukturze pamięci puli; służy diagnostyce i testom. */
  sizes(): { exclusions: number; unknownCounts: number; inflight: number; mainPins: number; lastAssigned: number } {
    return { exclusions: this.#exclusions.size, unknownCounts: this.#unknownCounts.size, inflight: this.#inflight.size, mainPins: this.#mainPins.size, lastAssigned: this.#lastAssigned.size };
  }

  /** Metoda odnawia czas aktywności przypisanej sesji głównej. */
  touchMain(session: string | undefined): void {
    if (!session) return;
    const pinned = this.#mainPins.get(session);
    if (pinned) this.#mainPins.set(session, [pinned[0], this.#clock()]);
  }

  /** Metoda przywraca pulę do stanu początkowego. */
  reset(): void {
    this.#exclusions.clear();
    this.#unknownCounts.clear();
    this.#mainPins.clear();
    this.#lastAssigned.clear();
  }
}

export { AccountPool, SESSION_VALUE_PATTERN, compareAccounts, requestSession };
export type { ExclusionView, PoolDependencies, PoolSettings, PoolSnapshot, RequestRole, Utilizations };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
