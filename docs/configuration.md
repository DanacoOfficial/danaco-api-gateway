<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
# Konfiguracja bramy

Brama nie zawiera żadnych adresów, nazw hostów ani ścieżek zależnych od serwera. Uruchamia się na dowolnym serwerze z samej konfiguracji, którą stanowią zmienne środowiska oraz opcjonalny plik JSON.

## Kolejność źródeł

1. Zmienne środowiska o przedrostku `DANACO_GATEWAY_` mają najwyższe pierwszeństwo.
2. Plik JSON wskazany zmienną `DANACO_GATEWAY_CONFIG` ma pierwszeństwo przed wartościami domyślnymi. Przykład znajduje się w pliku `config.example.json`.
3. Wartości domyślne opisane w tabelach poniżej.

Sekrety (`DANACO_GATEWAY_MASTER_KEY`, klucze zaplecz) można podać w pliku zamiast w zmiennej: zmienna z dopiskiem `_FILE`, na przykład `DANACO_GATEWAY_MASTER_KEY_FILE`, wskazuje plik, z którego brama czyta wartość i obcina końcowe białe znaki. Rozwiązanie jest zgodne z sekretami kontenerów.

Brama sprawdza całą konfigurację przy starcie i zgłasza wszystkie błędy naraz. Polecenie `config check` sprawdza konfigurację bez uruchamiania serwera.

## Klucz główny

`DANACO_GATEWAY_MASTER_KEY` jest wymagany. Klucz ma 32 bajty zapisane jako 64 znaki szesnastkowe albo jako tekst base64. Brama szyfruje nim algorytmem `AES-256-GCM` poświadczenia kont dostawców oraz sekrety drugiego składnika TOTP zapisane w bazie danych. Wygenerowanie klucza: `openssl rand -hex 32`. Utrata klucza uniemożliwia odczyt zapisanych poświadczeń, a zmiana klucza wymaga ponownego dodania kont dostawców. Klucz wyznacza też podpis bezstanowych tokenów CSRF formularzy.

## Serwer

| Zmienna | Klucz w pliku | Domyślnie | Znaczenie |
|---|---|---|---|
| `DANACO_GATEWAY_HOST` | `server.host` | `0.0.0.0` | Adres, na którym brama nasłuchuje. |
| `DANACO_GATEWAY_PORT` | `server.port` | `8080` | Port nasłuchu. |
| `DANACO_GATEWAY_PUBLIC_URL` | `server.public_url` | pusty | Publiczny adres bramy, na przykład `https://brama.example`. Służy do budowy adresu strony zatwierdzania kodu i adresów zaproszeń oraz włącza atrybut `Secure` plików cookie i nagłówek HSTS. Gdy jest pusty, brama wyprowadza adres z żądania. |
| `DANACO_GATEWAY_TRUST_PROXY_HEADERS` | `server.trust_proxy_headers` | `false` | Gdy ma wartość `true`, brama ufa nagłówkom `X-Forwarded-For`, `X-Forwarded-Proto` i `X-Forwarded-Host`. Włączaj tylko za serwerem proxy, który ustawia te nagłówki samodzielnie. |
| `DANACO_GATEWAY_TLS_CERT_FILE`, `DANACO_GATEWAY_TLS_KEY_FILE` | `server.tls_cert_file`, `server.tls_key_file` | puste | Certyfikat i klucz prywatny, przy których brama sama kończy TLS. Oba pola muszą być podane razem. |
| `DANACO_GATEWAY_MAX_BODY_BYTES` | `server.max_body_bytes` | `67108864` | Największy rozmiar treści żądania. |
| `DANACO_GATEWAY_LOG_LEVEL` | `logging.level` | `info` | Poziom dziennika: `debug`, `info`, `warn` albo `error`. |

## Baza danych

| Zmienna | Klucz w pliku | Domyślnie | Znaczenie |
|---|---|---|---|
| `DANACO_GATEWAY_DATABASE_URL` | `database.url` | `sqlite:./data/gateway.sqlite` | Adres bazy danych. Obsługiwane formy: `sqlite:ścieżka-do-pliku`, `sqlite::memory:` (wyłącznie próby) oraz `postgres://użytkownik:hasło@host:port/baza`. |

Brama stosuje migracje przy starcie. Polecenie `migrate` stosuje je bez uruchamiania serwera. SQLite działa w trybie WAL i jest odpowiedni dla jednej instancji bramy. Przy kilku instancjach należy użyć PostgreSQL.

## Rejestracja i konta

| Zmienna | Klucz w pliku | Domyślnie | Znaczenie |
|---|---|---|---|
| `DANACO_GATEWAY_REGISTRATION_MODE` | `registration.mode` | `invite` | Tryb rejestracji: `invite` (wyłącznie z zaproszenia), `open` (samodzielna rejestracja) albo `closed` (wyłączona; konta zakłada administrator). |
| `DANACO_GATEWAY_DEFAULT_PLAN` | `registration.default_plan` | `standard` | Plan nadawany nowym kontom. Brama zakłada go przy pierwszym starcie. |
| `DANACO_GATEWAY_INVITE_TTL_SECONDS` | `registration.invite_ttl_seconds` | `604800` | Ważność zaproszenia. |
| `DANACO_GATEWAY_MIN_PASSWORD_LENGTH` | `registration.min_password_length` | `12` | Najmniejsza długość hasła (nie mniej niż 8). |

## Tokeny i sesje

| Zmienna | Klucz w pliku | Domyślnie | Znaczenie |
|---|---|---|---|
| `DANACO_GATEWAY_ACCESS_TOKEN_TTL_SECONDS` | `tokens.access_ttl_seconds` | `3600` | Ważność tokenu dostępu. |
| `DANACO_GATEWAY_REFRESH_TOKEN_TTL_SECONDS` | `tokens.refresh_ttl_seconds` | `2592000` | Ważność tokenu odnowienia. |
| `DANACO_GATEWAY_DEVICE_CODE_TTL_SECONDS` | `tokens.device_code_ttl_seconds` | `600` | Ważność kodu urządzenia. |
| `DANACO_GATEWAY_DEVICE_INTERVAL_SECONDS` | `tokens.device_interval_seconds` | `5` | Najkrótszy odstęp odpytywania o tokeny. |
| `DANACO_GATEWAY_WEB_SESSION_TTL_SECONDS` | `tokens.web_session_ttl_seconds` | `43200` | Ważność sesji przeglądarkowej. |
| `DANACO_GATEWAY_TOKEN_CACHE_SECONDS` | `tokens.cache_seconds` | `15` | Czas, przez który instancja pamięta pozytywny wynik sprawdzenia tokenu. Wartość 0 wyłącza pamięć podręczną. Unieważnienie tokenu działa natychmiast na instancji, która je wykonała, a na pozostałych instancjach po upływie tego czasu. |

## Ograniczanie częstotliwości

| Zmienna | Klucz w pliku | Domyślnie | Znaczenie |
|---|---|---|---|
| `DANACO_GATEWAY_UNAUTHENTICATED_PER_MINUTE` | `rate_limit.unauthenticated_per_minute` | `30` | Liczba żądań na minutę z jednego adresu IP do punktów bez uwierzytelnienia (rozpoczęcie logowania urządzenia, odnawianie, logowanie i rejestracja w przeglądarce, introspekcja). |
| `DANACO_GATEWAY_LOGIN_FAILURES_MAX` | `rate_limit.login_failures_max` | `8` | Liczba kolejnych nieudanych logowań, po której konto zostaje zablokowane. |
| `DANACO_GATEWAY_LOGIN_LOCK_SECONDS` | `rate_limit.login_lock_seconds` | `900` | Czas blokady konta. |

Limity zużycia użytkowników (żądania na minutę, żądania równoległe, tokeny dzienne i miesięczne, dozwolone modele) ustawia się w planach. Opisuje je dokument o administracji.

## Dostawca modeli

| Zmienna | Klucz w pliku | Domyślnie | Znaczenie |
|---|---|---|---|
| `DANACO_GATEWAY_PROVIDER_BASE_URL` | `provider.base_url` | `https://api.anthropic.com` | Adres bazowy interfejsu dostawcy zgodnego z Messages. |
| `DANACO_GATEWAY_PROVIDER_API_VERSION` | `provider.api_version` | `2023-06-01` | Wartość nagłówka `anthropic-version`, gdy klient jej nie podał. |
| `DANACO_GATEWAY_PROVIDER_EXTRA_HEADERS` | `provider.extra_headers` | pusty | Obiekt JSON z nagłówkami dodawanymi do każdego żądania do dostawcy. |
| `DANACO_GATEWAY_PROVIDER_TOKEN_EXTRA_HEADERS` | `provider.token_extra_headers` | pusty | Obiekt JSON z nagłówkami dodawanymi tylko do żądań z kont uwierzytelnianych tokenem (rodzaje `token` i `oauth`). |
| `DANACO_GATEWAY_PROVIDER_OAUTH_TOKEN_URL` | `provider.oauth_token_url` | pusty | Adres punktu tokenów dostawcy używany do odnawiania tokenów kont rodzaju `oauth`. |
| `DANACO_GATEWAY_PROVIDER_OAUTH_CLIENT_ID` | `provider.oauth_client_id` | pusty | Identyfikator klienta przesyłany przy odnawianiu tokenów. |
| `DANACO_GATEWAY_PROVIDER_REFRESH_MARGIN_SECONDS` | `provider.refresh_margin_seconds` | `300` | Na ile sekund przed końcem ważności brama odnawia token konta. |
| `DANACO_GATEWAY_PROVIDER_TIMEOUT_SECONDS` | `provider.timeout_seconds` | `600` | Najdłuższy czas jednego żądania do dostawcy. |
| `DANACO_GATEWAY_EGRESS_PROXY_URL` | `provider.egress_proxy_url` | pusty | Serwer proxy dla ruchu do dostawcy. |
| `DANACO_GATEWAY_RESPONSE_HEADERS_ALLOWED` | `provider.response_headers_allowed` | lista podstawowa | Nagłówki odpowiedzi dostawcy przekazywane klientowi (lista po przecinkach, wzorzec zakończony gwiazdką oznacza przedrostek). Nagłówki identyfikujące organizację nigdy nie są przekazywane. |

### Rotacja kont

| Zmienna | Klucz w pliku | Domyślnie | Znaczenie |
|---|---|---|---|
| `DANACO_GATEWAY_EXCLUDING_STATUS_CODES` | `provider.excluding_status_codes` | `401,403,429` | Kody odpowiedzi dostawcy, po których konto jest blokowane i brama próbuje kolejnego konta. |
| `DANACO_GATEWAY_REPLACE_STATUS_CODES` | `provider.replace_status_codes` | `401,403` | Kody, po których konto jest blokowane bezterminowo do czasu wymiany poświadczenia. |
| `DANACO_GATEWAY_UNKNOWN_RESET_INITIAL_SECONDS` | `provider.unknown_reset_initial_seconds` | `60` | Pierwszy okres blokady, gdy odpowiedź nie zawiera terminu odnowienia limitu. Kolejne okresy są podwajane. |
| `DANACO_GATEWAY_UNKNOWN_RESET_MAX_SECONDS` | `provider.unknown_reset_max_seconds` | `3600` | Górna granica tego okresu. |
| `DANACO_GATEWAY_EXCLUSION_MAX_SECONDS` | `provider.exclusion_max_seconds` | `3024000` | Górna granica blokady terminowej. |
| `DANACO_GATEWAY_ROTATION_MAX_SECONDS` | `provider.rotation_max_seconds` | `120` | Najdłuższy czas wyboru konta dla jednego żądania. |
| `DANACO_GATEWAY_BALANCE_INFLIGHT_WEIGHT` | `provider.balance_inflight_weight` | `0.01` | Waga żądań w toku przy wyborze najmniej obciążonego konta. |
| `DANACO_GATEWAY_MAIN_SESSION_RESERVE_THRESHOLD` | `provider.main_session_reserve_threshold` | `0.9` | Zużycie konta, od którego konto jest ostatnim wyborem. |
| `DANACO_GATEWAY_MAIN_SESSION_RESERVE_MAX_SHARE` | `provider.main_session_reserve_max_share` | `0.5` | Największy udział kont zarezerwowanych dla sesji głównych. |
| `DANACO_GATEWAY_MAIN_SESSION_IDLE_SECONDS` | `provider.main_session_idle_seconds` | `3600` | Czas bezczynności, po którym sesja główna traci przypisanie do konta. |
| `DANACO_GATEWAY_GATEWAY_CONCURRENT_REQUESTS` | `provider.gateway_concurrent_requests` | `4000` | Łączna liczba żądań do modeli obsługiwanych jednocześnie przez instancję. |
| `DANACO_GATEWAY_CLIENT_QUEUE_MAX` | `provider.client_queue_max` | `1000` | Długość kolejki żądań oczekujących na wolne miejsce w limicie równoległości. |
| `DANACO_GATEWAY_CLIENT_QUEUE_TIMEOUT_SECONDS` | `provider.client_queue_timeout_seconds` | `30` | Najdłuższy czas oczekiwania w tej kolejce. |

## Modele i aliasy

| Zmienna | Klucz w pliku | Domyślnie | Znaczenie |
|---|---|---|---|
| `DANACO_GATEWAY_MODELS` | `models.ids` albo `models.list` | pusty | Lista modeli zwracana przez `GET /v1/models`: identyfikatory po przecinku albo tablica obiektów `{id, display_name}` w pliku. Przy pustej liście brama pyta dostawcę. |
| `DANACO_GATEWAY_MODEL_ALIAS_ENABLED` | `models.alias_enabled` | `false` | Włącza alias nazw modeli. |
| `DANACO_GATEWAY_MODEL_ALIAS_CLIENT_PREFIX` | `models.alias_client_prefix` | `danaco-` | Przedrostek nazwy modelu używany przez klienta. |
| `DANACO_GATEWAY_MODEL_ALIAS_UPSTREAM_PREFIX` | `models.alias_upstream_prefix` | `claude-` | Przedrostek nazwy modelu używany przez dostawcę. Brama zamienia go w żądaniu i odwraca w odpowiedzi. |

## Zaplecza

Dla każdej usługi z listy: `mcp`, `components`, `environments`, `sessions`, `runners`, `channels`, `marketplace`.

| Zmienna | Klucz w pliku | Domyślnie | Znaczenie |
|---|---|---|---|
| `DANACO_GATEWAY_BACKEND_<USŁUGA>_URL` | `backends.<usługa>.url` | pusty | Adres bazowy zaplecza. Usługa bez adresu odpowiada 503 `service_unavailable`. |
| `DANACO_GATEWAY_BACKEND_<USŁUGA>_KEY` | `backends.<usługa>.key` | pusty | Klucz usługi wysyłany do zaplecza w nagłówku `Authorization`. |
| `DANACO_GATEWAY_BACKEND_<USŁUGA>_TIMEOUT_SECONDS` | `backends.<usługa>.timeout_seconds` | `300` | Najdłuższy czas oczekiwania na nagłówki odpowiedzi zaplecza. |

W nazwach zmiennych `<USŁUGA>` zapisuje się wielkimi literami, na przykład `DANACO_GATEWAY_BACKEND_MCP_URL`.
