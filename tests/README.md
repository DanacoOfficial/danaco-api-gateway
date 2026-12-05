<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<!-- -->
<!-- Module:           tests/README.md -->
<!-- Responsibility:   Describes the directory tests/ of the repository. -->
<!-- Dependencies:     none -->
<!-- Author:           Danaco Official -->
<!-- Version:          0.2.0, 2026-12-05 -->
<!-- License:          see the LICENSE file or https://www.danaco-group.pl -->

# tests/

Testy przekrojowe repozytorium. Testy jednostkowe i integracyjne usługi leżą w `services/gateway/tests/`.

| Ścieżka | Sprawdza |
|---|---|
| `repository/test-layout.sh` | układ repozytorium względem profilu `usluga` i kontrola standardu projektu |
| `standard/` | kontrola standardu projektu (`tools/standard`) i narzędzie nagłówków |
| `verify/` | pełna weryfikacja lokalna (`tools/verify`) |
| `gateway/test-gateway.sh` | kontrola typów i testy usługi `services/gateway` bez sieci |

Testy PostgreSQL uruchamia `tools/postgres-test.sh` na tymczasowej instancji; `tests/postgres/test-postgres.sh` włącza je do `tests/run-all.sh`.
Brak programów PostgreSQL (`initdb`, `pg_ctl`, `psql`) jest jawnym błędem z instrukcją, a nie pominięciem testów; `tests/postgres/test-postgres-missing.sh` sprawdza ten komunikat.

`tests/run-all.sh` uruchamia każdy plik `tests/**/test-*.sh`. Testy usługi można uruchomić też bezpośrednio: `bun test` w katalogu
`services/gateway`.

<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- Support: support@danaco-group.pl -->
