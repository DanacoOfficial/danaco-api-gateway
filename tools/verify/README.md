<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<!-- -->
<!-- Module:           tools/verify/README.md -->
<!-- Responsibility:   Describes the local full verification: levels, stages, configuration, exceptions and the commit status. -->
<!-- Dependencies:     none -->
<!-- Author:           Danaco Official -->
<!-- Version:          0.2.0, 2026-12-05 -->
<!-- License:          see the LICENSE file or https://www.danaco-group.pl -->

# Pełna weryfikacja lokalna

Weryfikacja zastępuje kontrole w GitHub Actions: jedno polecenie uruchamia etapy 1–7 lokalnie, a wynik poziomu `full` jest zgłaszany
jako status commita `danaco/verification` (API statusów GitHub). Programy pochodzą z katalogu programów serwera i są wywoływane po
nazwie z `PATH` (zmienna `DANACO_PROGRAMS_BIN` dodaje katalog na początek wyszukiwania). Pliki `verify.py` i `configurability.py` są
identyczne w każdym repozytorium Danaco i nie są zmieniane lokalnie; zmiana idzie do wzorca w szablonie repozytorium.

## Wywołanie

```text
python3 -I tools/verify/verify.py --level pre-commit   # kilka sekund: zmienione pliki, standard, gitleaks na indeksie
python3 -I tools/verify/verify.py --level pre-push     # do 60 s: testy dotknięte zmianą
python3 -I tools/verify/verify.py --level full         # przed scaleniem: etapy 1–6
python3 -I tools/verify/verify.py --level release      # pełna weryfikacja z audytem zależności (etap 7)
python3 -I tools/verify/verify.py --level full --post-status   # zgłasza status danaco/verification dla bieżącego commita
python3 -I tools/verify/verify.py --level full --only 5        # tylko wybrane etapy (nazwy albo numery)
```

Kody wyjścia: 0 zaliczone albo tryb `report`, 1 niepowodzenie w trybie `block`, 2 błąd wywołania albo konfiguracji. Opcja `--json` daje wynik
maszynowy. Status commita wymaga czystego drzewa roboczego i poziomu `full` albo `release` bez opcji `--only`.

## Etapy

| Etap | Treść | Programy |
|---|---|---|
| 1 | poprawność statyczna: kompilacja i typy w trybie ścisłym, lintery, martwy kod, cykle importów, nagłówki plików, białe znaki, shellcheck, commity | ruff, mypy, vulture, tsc, oxlint, go vet, staticcheck, nilaway, cargo check, cargo clippy, shellcheck |
| 2 | wszystkie testy jednostkowe i integracyjne równolegle (w pre-push testy dotknięte zmianą), `tests/run-all.sh` | pytest-xdist, vitest, gotestsum, cargo-nextest, danaco-quality-check |
| 3 | jakość testów: 100% pokrycia zmienionych linii, wynik mutacji co najmniej 90% dla zmienionego kodu, zero testów-wydmuszek | danaco-quality-check --quality |
| 4 | testy z losowymi danymi (Hypothesis, znacznik `property`), kontraktowe (katalog `contracts/`), Schemathesis wobec OpenAPI | pytest, schemathesis |
| 5 | konfigurowalność (`configurability.py`) | brak (biblioteka standardowa) |
| 6 | standard projektu (`tools/standard`) i gitleaks | gitleaks |
| 7 | audyt zależności z lokalnej bazy (tylko poziom `release`) | osv-scanner |

Poziomy: `pre-commit` obejmuje etapy 1 (zmienione pliki), 5 (zmienione pliki) i 6; `pre-push` dodaje etap 2 w wersji dotkniętej zmianą;
`full` obejmuje etapy 1–6; `release` dodaje etap 7. Brak wymaganego programu to wynik `brak`: w trybie `block` poziomów `full` i `release`
jest niepowodzeniem, w pozostałych przypadkach ostrzeżeniem.

## Etap 5: konfigurowalność

Wartości zależne od środowiska leżą w zmiennych i konfiguracji, a nie w kodzie. Test wykrywa w kodzie (poza testami i modułem konfiguracji):

- `absolute-path`, `url`, `ip-address`, `host`, `port`: ścieżki bezwzględne, adresy URL, adresy IP, nazwa `localhost` i porty zapisane literałem;
- `account-name`: nazwy kont i baz zapisane literałem (`dbname`, `username`, `database`);
- `magic-number`: limity i czasy jako liczby (`timeout`, `ttl`, `interval`, `retries`, `limit`, `max_*`, `min_*`, `batch`, `workers`);
- `default-outside-config`: wartość domyślna zmiennej środowiska ustawiona poza modułem konfiguracji składnika;
- `variable-undocumented` i `variable-unused`: zmienna czytana w kodzie bez wiersza w `.env.example` i wiersz `.env.example` bez odczytu w kodzie.

Moduły konfiguracji składnika wskazuje pole `configurability.config_modules` (wzorce fnmatch; domyślnie `config.*`, `settings.*`, `config/*`,
`constants.*`). Zmienne spoza kodu (na przykład ustawiane przez platformę) wymienia `configurability.external_variables`.

## Wyjątki

Wyjątki leżą w `.github/verify-exceptions.tsv`: reguła (albo `*`), wzorzec ścieżki, fragment treści ustalenia (może być pusty) i
uzasadnienie. Wiersz bez uzasadnienia jest błędem weryfikacji.

## Konfiguracja

| Pole `.github/verify.json` | Znaczenie |
|---|---|
| `mode` | `report` (wynik bez blokady) albo `block` |
| `base` | gałąź bazowa porównania zmian (domyślnie `origin/main`) |
| `quality.coverage`, `quality.mutation` | progi etapu 3 w procentach (100 i 90) |
| `components` | lista składników `{"path", "stack"}`; bez niej składniki wykrywają pliki `pyproject.toml`, `requirements.txt`, `package.json`, `go.mod`, `Cargo.toml` |
| `contract` | katalogi kontraktów, plik OpenAPI i nazwa zmiennej środowiska z adresem działającej aplikacji dla Schemathesis |
| `step_timeout` | limit czasu jednego kroku w sekundach (1800) |

---

<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- Support: support@danaco-group.pl -->
