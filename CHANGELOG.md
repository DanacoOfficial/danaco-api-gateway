<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<!-- -->
<!-- Module:           CHANGELOG.md -->
<!-- Responsibility:   Records notable changes of Danaco API Gateway. -->
<!-- Dependencies:     none -->
<!-- Author:           Danaco Official -->
<!-- Version:          0.2.0, 2026-12-05 -->
<!-- License:          see the LICENSE file or https://www.danaco-group.pl -->

# Historia zmian

Format według [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), wersjonowanie według
[Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html). Wpisy w sekcjach `Added`, `Changed`,
`Deprecated`, `Removed`, `Fixed`, `Security`; wydanie otrzymuje sekcję `## [wersja] - RRRR-MM-DD`.

## [Unreleased]

### Added

- Status projektu w README i dokumentacji: w budowie, niewdrażana; działająca brama serwera to program Python z `danaco-config`.
- Przegląd struktur w pamięci co `DANACO_API_GATEWAY_MEMORY_SWEEP_INTERVAL_SECONDS`: usuwa wygasłe okna limitów żądań użytkowników,
  wpisy pamięci podręcznej tokenów, sumy zużycia i blokady kont; wykaz struktur i granic w `docs/memory-limits.md`.
- Ustawienia `DANACO_API_GATEWAY_MAIN_SESSION_MAX_PINS` i `DANACO_API_GATEWAY_MODEL_LIMITS_MAX_PER_ACCOUNT` (granice przypisań sesji głównych
  i limitów modeli konta).
- Testy ograniczeń pamięci (`services/gateway/tests/memory-limits.test.ts`) i testy PostgreSQL uruchamiane na tymczasowej instancji.

- Moduł konfiguracji `services/gateway/src/config.ts` jako jedyne miejsce czytające zmienne środowiska: typ, wartość
  domyślna albo status wymaganej i walidacja zakresu każdego ustawienia; opis ustawień dostępny programowo
  (`describeSettings`).
- Ustawienia dotąd wpisane w kodzie: limity i czasy serwera, tokenów, planu domyślnego, okna limitów, zadania okresowego,
  kosztów skrótu haseł, rozmiarów buforów dostawcy i listy w panelu (zmienne w `docs/configuration.md`).
- Testy: konfiguracja i zgodność `.env.example` oraz dokumentacji z modułem konfiguracji, zakaz czytania środowiska poza
  modułem konfiguracji, limity czasu dostawcy, kolejka żądań, czas wyboru konta, rozliczanie puli kont i limity z
  wstrzykniętym zegarem, blokada sieci w testach.
- Szablon repozytorium Danaco (profil `usluga`): dokumenty społeczności, zasady pracy w `docs/conventions/`, haki git,
  kontrola standardu projektu (`tools/standard`), pełna weryfikacja lokalna (`tools/verify`) i test układu repozytorium.

### Changed

- Układ repozytorium według profilu `usluga`: kod i testy w `services/gateway/`, pliki uruchomieniowe w `deploy/`.
- Zmienne środowiska mają przedrostek `DANACO_API_GATEWAY_` (dawniej `DANACO_GATEWAY_`); wykaz zmian w `docs/configuration.md`.
- Plik `env.example` zmieniono na `.env.example`; plik opisuje wyłącznie zmienne bez wartości.
- Wartości logiczne w konfiguracji przyjmują wyłącznie zapisy `1`, `true`, `yes`, `on`, `0`, `false`, `no`, `off`.
- Ustawienia puli kont, blokad i limitów nie mają wartości domyślnych poza modułem konfiguracji.
- Testy PostgreSQL przeniesiono do `services/gateway/tests/postgres.integration.ts` (polecenie `bun run test:postgres`).

### Fixed

- Okna `ClientLimits` (limit żądań na minutę) rosły z liczbą użytkowników, bo wpis klucza z niepustym oknem nigdy nie był usuwany.
- Okno żądań nieuwierzytelnionych miało tylko miękką granicę kluczy; teraz granica jest twarda.
- Pamięć podręczna tokenów mogła przekroczyć granicę wpisów o jeden.
- Treść żądań JSON, formularzy i `/v1/messages` oraz odpowiedź błędu dostawcy były czytane do pamięci w całości przed sprawdzeniem limitu;
  teraz czytanie jest przerywane po przekroczeniu limitu bajtów.
- Polecenie `bun run test:postgres` używało filtra zamiast ścieżki i nie uruchamiało testów.

### Removed

- Zapis `tak` jako wartości logicznej oraz wartości domyślne ustawień poza modułem konfiguracji.

<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- Support: support@danaco-group.pl -->
