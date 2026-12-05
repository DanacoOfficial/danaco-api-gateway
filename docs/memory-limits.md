<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<!-- -->
<!-- Module:           docs/memory-limits.md -->
<!-- Responsibility:   Lists the in-memory structures of the gateway with their growth limit or expiry and the tests that prove it. -->
<!-- Dependencies:     none -->
<!-- Author:           Danaco Official -->
<!-- Version:          0.2.0, 2026-12-05 -->
<!-- License:          see the LICENSE file or https://www.danaco-group.pl -->

# Struktury w pamięci bramy

Każda struktura w pamięci procesu, która rośnie z danymi wejściowymi (użytkownicy, adresy, sesje, nazwy modeli, treść żądań i odpowiedzi), ma granicę
albo wygasanie. Granice i okresy przeglądu są ustawieniami z przedrostkiem `DANACO_API_GATEWAY_` (opis w `configuration.md`). Przegląd okresowy
(`DANACO_API_GATEWAY_MEMORY_SWEEP_INTERVAL_SECONDS`) wywołuje `clientLimits.sweep()`, `anonymousLimiter.sweep()`, `auth.sweepCache()`, `meter.sweep()` i
`pool.expire()`.

| Struktura | Klucz (źródło danych) | Granica albo wygasanie | Ustawienie | Test |
|---|---|---|---|---|
| `ClientLimits.#windows`, `#overrides` | identyfikator użytkownika | wygasłe zdarzenia usuwane przy każdym wejściu klucza; przegląd usuwa klucze bez zdarzeń w oknie, bez żądań w toku i bez oczekujących | `RATE_WINDOW_SECONDS`, `MEMORY_SWEEP_INTERVAL_SECONDS` | `memory-limits.test.ts`: okna limitów żądań użytkowników |
| `ClientLimits.#inflight`, `#total` | identyfikator użytkownika | wpis usuwany przy zwolnieniu ostatniego żądania; liczba żądań ograniczona limitem planu i limitem procesu | `GATEWAY_CONCURRENT_REQUESTS`, plan | `pool-accounting.test.ts` |
| `ClientLimits.#waiters` (kolejka) | żądania ponad limit równoległości | długość kolejki i czas oczekiwania ograniczone | `CLIENT_QUEUE_MAX`, `CLIENT_QUEUE_TIMEOUT_SECONDS` | `memory-limits.test.ts`, `proxy-timeouts.test.ts` |
| `SlidingWindow.#hits` (żądania nieuwierzytelnione) | adres IP i rodzaj punktu | twarda granica liczby kluczy (usuwane najpierw wygasłe, potem najdawniej użyte) i przegląd okresowy | `RATE_MAX_TRACKED_KEYS`, `RATE_WINDOW_SECONDS` | `memory-limits.test.ts` |
| `AuthService.#cache` | skrót tokenu | granica liczby wpisów (po osiągnięciu czyszczona w całości), wpisy wygasają po czasie pamięci, przegląd usuwa wygasłe | `TOKEN_CACHE_MAX_ENTRIES`, `TOKEN_CACHE_SECONDS` | `memory-limits.test.ts` |
| `UsageMeter.#totals` | identyfikator użytkownika | wpis wygasa po czasie pamięci i po zmianie dnia; przegląd usuwa wygasłe | `USAGE_CACHE_SECONDS` | `memory-limits.test.ts` |
| `AccountPool.#mainPins` | identyfikator sesji z nagłówka albo treści żądania | granica liczby przypisań (usuwane najdawniej aktywne), wygasanie po bezczynności, przegląd | `MAIN_SESSION_MAX_PINS`, `MAIN_SESSION_IDLE_SECONDS` | `memory-limits.test.ts` |
| `AccountPool.#exclusions` | konto i nazwa modelu z żądania | blokady terminowe wygasają i są usuwane przeglądem; blokady bezterminowe dotyczą tylko całego konta (liczba kont) | `EXCLUSION_MAX_SECONDS`, `UNKNOWN_RESET_MAX_SECONDS` | `memory-limits.test.ts`, `pool-accounting.test.ts` |
| `AccountPool.#unknownCounts`, `#lastAssigned`, `#inflight` | nazwa konta | liczba kont; wpisy kont spoza listy usuwa przegląd, `#inflight` usuwany przy zerze | | `memory-limits.test.ts`, `pool-accounting.test.ts` |
| `AccountLimitsState.#accounts` (limity modeli w `model_limits`) | konto; nazwa modelu z żądania | liczba kont; limity modeli: granica na konto (usuwane o najwcześniejszym terminie) i usuwanie po terminie odnowienia przy zapisie odpowiedzi | `MODEL_LIMITS_MAX_PER_ACCOUNT` | `memory-limits.test.ts` |
| `ProviderRegistry.#credentials`, `#records`, `#refreshing` | nazwa konta (administrator) | liczba kont; `#refreshing` usuwany po zakończeniu odnowienia, ponowne wczytanie przy zmianie kont | | `messages.test.ts` |
| Treść żądania (JSON, formularze, `/v1/messages`) | rozmiar treści żądania | czytanie przerywane po przekroczeniu limitu (błąd 413) | `JSON_BODY_MAX_BYTES`, `MAX_BODY_BYTES` | `memory-limits.test.ts`, `messages.test.ts` |
| Treść błędu dostawcy | odpowiedź dostawcy | czytany tylko początek, reszta strumienia przerywana | `PROVIDER_ERROR_READ_LIMIT_BYTES` | `memory-limits.test.ts` |
| `UsageScanner.#buffer` | odpowiedź dostawcy | czytanie liczników kończy się po przekroczeniu limitu bajtów | `USAGE_SCAN_LIMIT_BYTES` | `memory-limits.test.ts` |
| `Reader.declarations` (moduł konfiguracji) | stała lista ustawień | tylko przy opisie ustawień | | `config.test.ts` |

Odpowiedzi dostawcy przekazywane klientowi są strumieniowane bez buforowania całości. Dane trwałe (tabele bazy danych) nie należą do tej listy; zadanie
okresowe (`SWEEP_INTERVAL_SECONDS`) usuwa z bazy wygasłe tokeny, kody urządzeń i sesje oraz wpisy dziennika audytu starsze niż
`AUDIT_RETENTION_DAYS` (domyślnie 365 dni; 0 wyłącza usuwanie).

<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- Support: support@danaco-group.pl -->
