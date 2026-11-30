// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
// Moduł egzekwuje limity żądań użytkowników przed skierowaniem żądania do dostawcy. Limit minutowy
// działa w oknie przesuwnym osobno dla każdego użytkownika, a limit równoległości działa dla
// użytkownika oraz dla całego procesu. Żądanie ponad limit równoległości czeka w kolejce.

/** Interfejs opisuje wynik dopuszczenia; pole `retryAfterSeconds` zawiera wartość nagłówka Retry-After przy odmowie. */
interface Admission {
  admitted: boolean;
  reason: string;
  retryAfterSeconds: number;
}

/** Interfejs zawiera ustawienia egzekwowania limitów; zegar monotoniczny zwraca sekundy. */
interface LimitSettings {
  perMinute: number;
  concurrent: number;
  queueMax?: number;
  queueTimeoutSeconds?: number;
  gatewayConcurrent?: number;
  clock?: () => number;
}

interface Waiter {
  key: string;
  resolve: (admitted: boolean) => void;
  done: boolean;
}

/** Klasa dopuszcza żądania według limitu minutowego i limitu równoległości, z kolejką oczekujących w kolejności przyjścia. */
class ClientLimits {
  readonly #perMinute: number;
  readonly #concurrent: number;
  readonly #queueMax: number;
  readonly #queueTimeoutSeconds: number;
  readonly #gatewayConcurrent: number;
  readonly #clock: () => number;
  readonly #windows = new Map<string, number[]>();
  readonly #inflight = new Map<string, number>();
  readonly #overrides = new Map<string, [perMinute: number, concurrent: number]>();
  #waiters: Waiter[] = [];
  #total = 0;

  constructor(settings: LimitSettings) {
    this.#perMinute = settings.perMinute;
    this.#concurrent = settings.concurrent;
    this.#queueMax = settings.queueMax ?? 0;
    this.#queueTimeoutSeconds = settings.queueTimeoutSeconds ?? 0;
    this.#gatewayConcurrent = settings.gatewayConcurrent ?? 2 ** 30;
    this.#clock = settings.clock ?? (() => performance.now() / 1000);
  }

  #limitsFor(key: string): [number, number] {
    return this.#overrides.get(key) ?? [this.#perMinute, this.#concurrent];
  }

  #admissible(key: string): boolean {
    return (this.#inflight.get(key) ?? 0) < this.#limitsFor(key)[1] && this.#total < this.#gatewayConcurrent;
  }

  #admit(key: string): void {
    this.#inflight.set(key, (this.#inflight.get(key) ?? 0) + 1);
    this.#total += 1;
  }

  /**
   * Metoda ubiega się o dopuszczenie żądania użytkownika. Żądanie ponad limit minutowy jest odrzucane
   * bez kolejkowania, a żądanie ponad limit równoległości czeka, o ile kolejka nie jest pełna.
   * Parametr `limits` zastępuje limity domyślne klucza, na przykład limity planu użytkownika.
   */
  async enter(key: string, limits?: [perMinute: number, concurrent: number]): Promise<Admission> {
    if (limits) this.#overrides.set(key, limits);
    const perMinute = this.#limitsFor(key)[0];
    const now = this.#clock();
    const window = this.#windows.get(key) ?? [];
    this.#windows.set(key, window);
    while (window.length > 0 && now - (window[0] ?? 0) >= 60) window.shift();
    if (perMinute > 0 && window.length >= perMinute) {
      const retry = Math.max(1, Math.trunc(60 - (now - (window[0] ?? now))) + 1);
      return { admitted: false, reason: `Limit planu wynosi ${perMinute} żądań na minutę. Ponów żądanie po czasie podanym w nagłówku Retry-After.`, retryAfterSeconds: retry };
    }
    window.push(now);
    if (this.#admissible(key) && !this.#waiters.some((waiter) => waiter.key === key)) {
      this.#admit(key);
      return { admitted: true, reason: "", retryAfterSeconds: 0 };
    }
    if (this.#waiters.length >= this.#queueMax || this.#queueTimeoutSeconds <= 0)
      return { admitted: false, reason: "Limit żądań równoległych jest wyczerpany, a kolejka oczekujących jest pełna. Ponów żądanie po czasie podanym w nagłówku Retry-After.", retryAfterSeconds: 1 };
    return this.#wait(key);
  }

  #wait(key: string): Promise<Admission> {
    return new Promise<Admission>((resolve) => {
      const waiter: Waiter = { key, done: false, resolve: () => undefined };
      const timer = setTimeout(() => {
        if (waiter.done) return;
        waiter.done = true;
        this.#waiters = this.#waiters.filter((entry) => entry !== waiter);
        resolve({ admitted: false, reason: `Żądanie czekało w kolejce dłużej niż ${Math.trunc(this.#queueTimeoutSeconds)} s. Ponów żądanie po czasie podanym w nagłówku Retry-After.`, retryAfterSeconds: 1 });
      }, this.#queueTimeoutSeconds * 1000);
      waiter.resolve = () => {
        clearTimeout(timer);
        resolve({ admitted: true, reason: "", retryAfterSeconds: 0 });
      };
      this.#waiters.push(waiter);
    });
  }

  /** Metoda zwalnia dopuszczenie żądania po jego zakończeniu i przebudza oczekujących, których można dopuścić. */
  leave(key: string): void {
    const count = (this.#inflight.get(key) ?? 0) - 1;
    if (count > 0) this.#inflight.set(key, count);
    else {
      this.#inflight.delete(key);
      const window = this.#windows.get(key);
      if (window !== undefined && window.length === 0) {
        this.#windows.delete(key);
        this.#overrides.delete(key);
      }
    }
    this.#total = Math.max(0, this.#total - 1);
    this.#wake();
  }

  #wake(): void {
    for (const waiter of [...this.#waiters]) {
      if (waiter.done) continue;
      if (this.#admissible(waiter.key)) {
        this.#admit(waiter.key);
        waiter.done = true;
        this.#waiters = this.#waiters.filter((entry) => entry !== waiter);
        waiter.resolve(true);
      }
      if (this.#total >= this.#gatewayConcurrent) break;
    }
  }

  /** Metoda zwraca liczbę żądań w toku w całym procesie oraz liczbę oczekujących w kolejce. */
  state(): { inflight: number; queued: number } {
    return { inflight: this.#total, queued: this.#waiters.length };
  }
}

/** Klasa liczy zdarzenia w oknie przesuwnym dla dowolnego klucza i służy do ograniczania żądań nieuwierzytelnionych. */
class SlidingWindow {
  readonly #limit: number;
  readonly #windowSeconds: number;
  readonly #clock: () => number;
  readonly #hits = new Map<string, number[]>();

  constructor(limit: number, windowSeconds: number, clock: () => number = () => Date.now() / 1000) {
    this.#limit = limit;
    this.#windowSeconds = windowSeconds;
    this.#clock = clock;
  }

  /** Metoda zapisuje zdarzenie i zwraca czas oczekiwania w sekundach, gdy limit został przekroczony, albo zero. */
  hit(key: string): number {
    const now = this.#clock();
    const list = (this.#hits.get(key) ?? []).filter((at) => now - at < this.#windowSeconds);
    if (list.length >= this.#limit) {
      this.#hits.set(key, list);
      return Math.max(1, Math.ceil(this.#windowSeconds - (now - (list[0] ?? now))));
    }
    list.push(now);
    this.#hits.set(key, list);
    if (this.#hits.size > 50000) this.sweep();
    return 0;
  }

  /** Metoda usuwa klucze bez zdarzeń w bieżącym oknie. */
  sweep(): void {
    const now = this.#clock();
    for (const [key, list] of this.#hits) if (list.every((at) => now - at >= this.#windowSeconds)) this.#hits.delete(key);
  }
}

export { ClientLimits, SlidingWindow };
export type { Admission, LimitSettings };
