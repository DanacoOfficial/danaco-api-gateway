// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/models/exclusion.ts
// Responsibility:   Determines the exclusion of a provider account: kind, scope and term.
// Dependencies:     none
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł wyznacza blokadę konta dostawcy: jej rodzaj, zakres i termin. Wyznaczenie opiera się na kodzie
// odpowiedzi, nagłówkach limitu oraz opisie błędu dostawcy po odrzuceniu żądania. Kod z listy kodów
// wymiany poświadczenia (domyślnie 401 i 403) blokuje całe konto bezterminowo, a blokadę zdejmuje
// dopiero wymiana poświadczenia. Z tego powodu na konta dostawców nie należy kierować żądań próbnych.

/** Stała zawiera wspólny przedrostek nagłówków limitu zwracanych przez dostawcę. */
const RATELIMIT_PREFIX = "anthropic-ratelimit-unified-";
/** Stała wylicza okna limitu obejmujące całe konto; odrzucenie w innym oknie dotyczy tylko modelu żądania. */
const ACCOUNT_WINDOWS: readonly string[] = ["5h", "7d"];
/** Stała przypisuje przyczyny odrzucenia z nagłówka `representative-claim` do okien konta. */
const CLAIM_WINDOWS: Readonly<Record<string, string>> = { five_hour: "5h", seven_day: "7d" };
/** Stała oznacza blokadę bezterminową, czyli brak terminu zdjęcia blokady konta. */
const INFINITY = Number.POSITIVE_INFINITY;

/** Funkcja zwraca okno limitu odpowiadające przyczynie odrzucenia z nagłówka `representative-claim` albo `undefined`. */
function claimWindow(claim: string): string | undefined {
  return Object.hasOwn(CLAIM_WINDOWS, claim) ? CLAIM_WINDOWS[claim] : undefined;
}

/** Typ opisuje mapę nagłówków odpowiedzi o nazwach zapisanych małymi literami. */
type LowerHeaders = Readonly<Record<string, string | undefined>>;

/**
 * Typ wylicza rodzaje blokady konta: `limit` dla blokady terminowej wynikającej z limitu, `unknown`
 * dla blokady o okresie domyślnym przy braku terminu odnowienia, `replace` dla blokady bezterminowej
 * wymagającej wymiany poświadczenia oraz `denied` dla trwałej odmowy na poziomie organizacji.
 */
type ExclusionKind = "limit" | "unknown" | "replace" | "denied";

/** Interfejs opisuje okno limitu odczytane z nagłówków: zużycie, termin odnowienia i status. */
interface RateWindow {
  utilization?: number;
  reset?: number;
  status?: string;
}

/** Interfejs opisuje blokadę; pusty tekst w polu modelu oznacza blokadę całego konta. */
interface Exclusion {
  until: number;
  kind: ExclusionKind;
  model: string;
  window: string | null;
  reason: string;
  since: number;
}

/** Interfejs zawiera parametry wyznaczania blokady oraz opis błędu dostawcy włączany do uzasadnienia. */
interface ExclusionOptions {
  replaceCodes: readonly number[];
  unknownInitialSeconds: number;
  unknownMaxSeconds: number;
  maxSeconds: number;
  errorType?: string;
  errorMessage?: string;
}

/** Funkcja zamienia zapis liczby z nagłówka (także `inf` i `nan`) na liczbę albo zwraca `undefined` dla innego zapisu. */
function toFloat(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  if (/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) return Number(text);
  const lowered = text.toLowerCase();
  if (/^[+-]?(inf|infinity)$/.test(lowered)) return lowered.startsWith("-") ? -Infinity : Infinity;
  if (/^[+-]?nan$/.test(lowered)) return Number.NaN;
  return undefined;
}

/** Funkcja zwraca termin (sekundy epoki) z nagłówka `retry-after` podanego w sekundach albo jako data HTTP. */
function retryAfterUntil(headers: LowerHeaders, now: number): number | undefined {
  const raw = (headers["retry-after"] ?? "").trim();
  if (!raw) return undefined;
  const seconds = toFloat(raw);
  if (seconds !== undefined) return now + (seconds > 0 ? seconds : 0);
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? undefined : parsed / 1000;
}

/** Funkcja zwraca ogólny status limitu z nagłówków zapisany małymi literami albo pusty tekst. */
function overallStatus(headers: LowerHeaders): string {
  return (headers[RATELIMIT_PREFIX + "status"] ?? "").trim().toLowerCase();
}

/** Funkcja zwraca okna limitu z nagłówków i pomija okna `overage`, bo ich status dotyczy rozliczenia ponad limit. */
function ratelimitWindows(headers: LowerHeaders): Map<string, RateWindow> {
  const windows = new Map<string, RateWindow>();
  for (const [name, value] of Object.entries(headers)) {
    if (!name.startsWith(RATELIMIT_PREFIX)) continue;
    const rest = name.slice(RATELIMIT_PREFIX.length);
    const cut = rest.lastIndexOf("-");
    const window = cut < 0 ? "" : rest.slice(0, cut);
    const field = cut < 0 ? rest : rest.slice(cut + 1);
    if (!window || window.startsWith("overage")) continue;
    if (field !== "utilization" && field !== "reset" && field !== "status") continue;
    const entry = windows.get(window) ?? {};
    windows.set(window, entry);
    if (field === "status") entry.status = (value ?? "").trim().toLowerCase();
    else {
      const number = toFloat(value);
      if (number !== undefined) entry[field] = number;
    }
  }
  return windows;
}

/** Funkcja rozstrzyga, czy odrzucone żądanie zostało rozliczone ponad limit konta. */
function usingOverage(headers: LowerHeaders): boolean {
  const overage = (headers[RATELIMIT_PREFIX + "overage-status"] ?? "").trim().toLowerCase();
  return overallStatus(headers) === "rejected" && (overage === "allowed" || overage === "allowed_warning");
}

/** Funkcja rozstrzyga, czy nagłówki potwierdzają zużycie limitu: status ogólny `rejected` albo okno z zużyciem lub odrzuceniem. */
function usageConfirmed(headers: LowerHeaders): boolean {
  if (overallStatus(headers) === "rejected") return true;
  for (const entry of ratelimitWindows(headers).values()) if (entry.utilization !== undefined || entry.status === "rejected") return true;
  return false;
}

/** Funkcja zwraca okna limitu o statusie `rejected` wraz z terminami ich odnowienia. */
function rejectedWindows(headers: LowerHeaders): Map<string, number | undefined> {
  const rejected = new Map<string, number | undefined>();
  for (const [window, entry] of ratelimitWindows(headers)) if (entry.status === "rejected") rejected.set(window, entry.reset);
  if (rejected.size > 0 || overallStatus(headers) !== "rejected") return rejected;
  const claim = (headers[RATELIMIT_PREFIX + "representative-claim"] ?? "").trim();
  if (claim) rejected.set(claimWindow(claim) ?? claim, toFloat(headers[RATELIMIT_PREFIX + "reset"]));
  return rejected;
}

/** Funkcja zwraca reprezentatywną przyczynę odrzucenia, gdy status ogólny wskazuje odrzucenie; w przeciwnym razie zwraca tekst pusty. */
function rejectionClaim(headers: LowerHeaders): string {
  if (overallStatus(headers) !== "rejected") return "";
  return (headers[RATELIMIT_PREFIX + "representative-claim"] ?? "").trim();
}

/** Funkcja rozstrzyga, czy odrzucenie dotyczy wyłącznie modelu żądania, a nie całego konta. */
function modelScopedRejection(headers: LowerHeaders): boolean {
  const rejected = rejectedWindows(headers);
  for (const window of rejected.keys()) if (ACCOUNT_WINDOWS.includes(window)) return false;
  const claim = rejectionClaim(headers);
  if (claim) return claimWindow(claim) === undefined;
  return rejected.size > 0;
}

/** Funkcja zwraca okres blokady `unknown`: początkowy, podwajany przy kolejnych odrzuceniach, do wartości granicznej. */
function unknownSeconds(count: number, initial: number, max: number): number {
  return Math.min(initial * 2 ** Math.max(0, count), max);
}

/** Funkcja składa fragment uzasadnienia blokady z typu i komunikatu błędu dostawcy. */
function errorDetail(errorType: string, errorMessage: string): string {
  if (!errorType && !errorMessage) return "";
  return ` ${errorType}: ${errorMessage}`.replace(/[: ]+$/, "");
}

/**
 * Funkcja wyznacza blokadę konta z kodu odpowiedzi, nagłówków limitu i błędu dostawcy. Dla kodów
 * wymiany poświadczenia błąd `permission_error` dotyczący organizacji blokuje konto stanem `denied`,
 * taki błąd dotyczący modelu blokuje model na okres domyślny, a pozostałe błędy dają stan `replace`.
 * Dla pozostałych kodów termin odnowienia pochodzi od dostawcy: okno 5h albo 7d blokuje konto, a
 * okno węższe albo jego brak blokuje model.
 */
function exclusionFor(
  status: number,
  headers: LowerHeaders,
  now: number,
  model: string | null | undefined,
  unknownCount: number,
  options: ExclusionOptions,
): Exclusion {
  const { replaceCodes, unknownInitialSeconds: initial, unknownMaxSeconds: unknownMax, maxSeconds } = options;
  const errorType = options.errorType ?? "";
  const errorMessage = options.errorMessage ?? "";
  const detail = errorDetail(errorType, errorMessage);
  const modelName = model && model !== "-" ? model : "";
  if (replaceCodes.includes(status)) {
    if (errorType === "permission_error" && errorMessage.toLowerCase().includes("organization"))
      return { until: INFINITY, kind: "denied", model: "", window: null, reason: `http_${status}${detail}`, since: 0 };
    if (errorType === "permission_error" && modelName)
      return { until: now + unknownSeconds(unknownCount, initial, unknownMax), kind: "unknown", model: modelName, window: null, reason: `http_${status}${detail}`, since: 0 };
    return { until: INFINITY, kind: "replace", model: "", window: null, reason: `http_${status}${detail}`, since: 0 };
  }
  const retry = retryAfterUntil(headers, now);
  const rejected = new Map([...rejectedWindows(headers)].filter(([, reset]) => reset));
  const accountRejected = new Map([...rejected].filter(([window]) => ACCOUNT_WINDOWS.includes(window)));
  const chosen = accountRejected.size > 0 ? accountRejected : rejected;
  const unified = toFloat(headers[RATELIMIT_PREFIX + "reset"]);
  const claim = (headers[RATELIMIT_PREFIX + "representative-claim"] ?? "").trim();
  let window: string | null = null;
  const candidates: number[] = [];
  if (chosen.size > 0) {
    let best: [string, number] | undefined;
    for (const [name, reset] of chosen) if (reset !== undefined && (!best || reset > best[1])) best = [name, reset];
    if (best) {
      window = best[0];
      candidates.push(best[1]);
    }
  } else if (unified !== undefined && unified !== 0) {
    candidates.push(unified);
    window = claimWindow(claim) ?? (claim || null);
  }
  if (retry !== undefined) {
    candidates.push(retry);
    window = window ?? "retry-after";
  }
  const until = candidates.length > 0 ? Math.max(...candidates) : undefined;
  const accountWide = usageConfirmed(headers) && !modelScopedRejection(headers);
  const scope = accountWide ? "" : modelName;
  const claimText = rejectionClaim(headers) ? ` claim=${rejectionClaim(headers)}` : "";
  if (until === undefined || until <= now)
    return {
      until: now + unknownSeconds(unknownCount, initial, unknownMax),
      kind: "unknown",
      model: scope,
      window: null,
      reason: `http_${status}${claimText}${detail}; response without reset time, default exclusion period`,
      since: 0,
    };
  return { until: Math.min(until, now + maxSeconds), kind: "limit", model: scope, window, reason: `http_${status}${claimText}${detail}`, since: 0 };
}

/** Funkcja zwraca prawdę, gdy dostawca odrzucił żądanie z powodu konta: kod z listy kodów blokujących albo status limitu `rejected` przy kodzie od 400. */
function providerRejection(status: number, headers: LowerHeaders, codes: readonly number[]): boolean {
  if (codes.includes(status)) return true;
  if (status < 400) return false;
  return Object.entries(headers).some(([name, value]) => name.startsWith(RATELIMIT_PREFIX) && name.endsWith("status") && (value ?? "").trim().toLowerCase() === "rejected");
}

/** Funkcja składa czytelne uzasadnienie odrzucenia z istotnych nagłówków limitu. */
function rejectionReason(headers: LowerHeaders): string {
  const fields = [RATELIMIT_PREFIX + "status", RATELIMIT_PREFIX + "representative-claim"];
  const extra = Object.keys(headers)
    .filter((name) => name.startsWith(RATELIMIT_PREFIX) && !fields.includes(name) && (name.endsWith("-status") || name.endsWith("-reason")))
    .sort();
  const names = [...fields, ...extra, "retry-after"];
  const parts = names.filter((name) => headers[name]).map((name) => `${name.replace(RATELIMIT_PREFIX, "")}=${headers[name]}`);
  return parts.join(", ") || "response without rate-limit headers";
}

export {
  ACCOUNT_WINDOWS,
  CLAIM_WINDOWS,
  INFINITY,
  RATELIMIT_PREFIX,
  exclusionFor,
  modelScopedRejection,
  providerRejection,
  ratelimitWindows,
  rejectedWindows,
  rejectionClaim,
  rejectionReason,
  retryAfterUntil,
  usageConfirmed,
  usingOverage,
};
export type { Exclusion, ExclusionKind, ExclusionOptions, LowerHeaders, RateWindow };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
