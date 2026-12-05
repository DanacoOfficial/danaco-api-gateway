<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<!-- -->
<!-- Module:           services/gateway/README.md -->
<!-- Responsibility:   Describes the gateway service: structure, commands, configuration and tests. -->
<!-- Dependencies:     none -->
<!-- Author:           Danaco Official -->
<!-- Version:          0.2.0, 2026-12-05 -->
<!-- License:          see the LICENSE file or https://www.danaco-group.pl -->

# Usługa gateway

Status: w budowie, niewdrażana; działająca brama serwera to program Python z repozytorium `danaco-config`.

Brama API w Bun i TypeScript (tryb ścisły): logowanie urządzenia i tokeny, konta użytkowników z planami limitów, pośrednictwo
modeli z pulą kont dostawcy (rotacja, blokady, limity okien) i trasowanie do usług zaplecza. Bazą jest SQLite albo PostgreSQL.

## Wymagania

- Bun 1.3 albo nowszy (plik blokady `bun.lock`), TypeScript przez `bun run typecheck`.

## Polecenia

```bash
bun install --frozen-lockfile
bun run typecheck        # tsc --noEmit w trybie ścisłym
bun test                 # testy bez sieci i bez działającej bramy
bun run test:postgres    # testy PostgreSQL; wymagają zmiennej DANACO_API_GATEWAY_TEST_POSTGRES_URL
bash ../../tools/postgres-test.sh   # te same testy na tymczasowej lokalnej instancji PostgreSQL (initdb, pg_ctl), usuwanej po teście
bun src/main.ts help     # lista poleceń serwera i administracji
```

## Układ katalogu

| Ścieżka | Zawartość |
|---|---|
| `src/config.ts` | jedyny moduł czytający zmienne środowiska: typy, wartości domyślne, wymagane ustawienia, walidacja |
| `src/main.ts`, `src/cli.ts` | punkt wejścia (`serve`, `healthcheck`, `migrate`, `config check`) i polecenia administracyjne |
| `src/app.ts`, `src/routes/`, `src/web/` | warstwa HTTP: punkty `/v1/*`, trasowanie do zaplecz, strony i panel administratora |
| `src/auth.ts`, `src/crypto.ts`, `src/store.ts`, `src/db.ts`, `src/migrations.ts` | konta, tokeny, szyfrowanie, magazyny danych i migracje |
| `src/models/` | pośrednictwo modeli: broker, pula kont, blokady, limity okien, limity żądań, odczyt zużycia |
| `tests/` | testy jednostkowe i integracyjne (`*.test.ts`), moduł `offline.ts` blokujący sieć, moduły pomocnicze testów |
| `bunfig.toml` | konfiguracja uruchamiania testów: moduł `tests/offline.ts` ładowany przed testami |
| `Dockerfile`, `.dockerignore` | obraz kontenera usługi (plik compose leży w `deploy/`) |

## Konfiguracja

Zmienne środowiska o przedrostku `DANACO_API_GATEWAY_` i opcjonalny plik JSON; opis w `docs/configuration.md`, wzór zmiennych w
`.env.example`, przykład pliku w `deploy/config.example.json`. Moduły poza `src/config.ts` nie czytają środowiska i nie zawierają
adresów, portów, ścieżek hosta ani limitów zapisanych literałem; pilnuje tego `tests/config.test.ts`.

## Testy

Testy są prawdziwe: używają bazy SQLite w pamięci, podstawionego dostawcy i zaplecza oraz wstrzykniętego zegara. Moduł
`tests/offline.ts` zastępuje globalny `fetch`, więc żaden test nie łączy się z działającą bramą ani z siecią. Testy zapisują pliki
tylko w katalogu tymczasowym z `TMPDIR` i usuwają je po zakończeniu.

<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- Support: support@danaco-group.pl -->
