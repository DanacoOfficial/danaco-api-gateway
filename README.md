<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.png">
  <img src=".github/assets/banner.png" alt="Danaco API Gateway" width="100%">
</picture>
</p>

> **About.** Danaco API Gateway: service gateway of Danaco Code — Danaco account sign-in, model provider keys and routing to backend services. Part of [Danaco Official](https://github.com/DanacoOfficial), owned by Danaco Holding Group sp. z o.o. The documentation below is written in Polish.

# Danaco API Gateway

Brama danaco-code jest zdalną usługą sieciową, przez którą silnik danaco-code każdego użytkownika loguje się kontem Danaco, korzysta z modeli i z pozostałych usług produktu. Silnik zna tylko jedną domenę, czyli adres bramy, i pobiera wszystko spod ścieżek `/v1/*`.

## Rola bramy

- Silnik uwierzytelnia się wobec bramy wyłącznie jako użytkownik Danaco (logowanie urządzenia, tokeny krótkotrwałe z odnawianiem, tokeny długoterminowe do pracy automatycznej).
- Brama przechowuje tokeny i klucze dostawców modeli oraz ich rotację. Silnik nigdy ich nie widzi.
- Brama trasuje żądania do usług zaplecza (serwer MCP programów Danaco, dystrybucja komponentów, środowiska, sesje, runnery, kanały i marketplace), dodając tożsamość użytkownika i klucz usługi.
- Brama nie jest związana z żadnym serwerem: uruchamia się z samej konfiguracji (zmienne środowiska i plik JSON).

## Funkcje

- Konta użytkowników: rejestracja z zaproszenia (domyślnie), otwarta albo wyłączona; logowanie w przeglądarce hasłem z opcjonalnym drugim składnikiem TOTP; zatwierdzanie kodu urządzenia; plany i limity zużycia.
- Pośrednictwo modeli: pula kont dostawców, rotacja, blokady kont po odmowie, ponawianie, strumieniowanie SSE, licznik zużycia na użytkownika, konto i model.
- Trasowanie do zaplecz ze sprawdzeniem tokenu, z przekazywaniem strumieni i z odpowiedzią 503 `service_unavailable` dla zaplecza, które nie jest skonfigurowane.
- Administracja: polecenia wiersza poleceń, panel administracyjny wyłącznie dla administratora oraz dziennik audytu.
- Przechowywanie: SQLite (domyślnie) albo PostgreSQL, z migracjami.
- Bezpieczeństwo: skróty tokenów i haseł (`Argon2id`), szyfrowanie poświadczeń kont dostawców, ograniczanie częstotliwości żądań, tokeny CSRF, dziennik bez sekretów.

## Interfejs w skrócie

| Punkt | Przeznaczenie |
|---|---|
| `POST /v1/auth/device`, `POST /v1/auth/token` | Logowanie urządzenia |
| `POST /v1/auth/refresh`, `POST /v1/auth/logout`, `GET /v1/auth/me` | Odnawianie, wylogowanie, dane użytkownika |
| `POST`, `GET`, `DELETE /v1/auth/long-lived-tokens` | Tokeny długoterminowe wydawane z silnika |
| `POST /v1/auth/introspect` | Sprawdzenie tokenu przez usługę zaplecza z kluczem usługi |
| `POST /v1/messages`, `GET /v1/models` | Modele zgodne z interfejsem Messages, także strumieniowo |
| `/v1/code/mcp`, `/v1/code/files/*`, `/v1/code/components/*`, `/v1/code/environments`, `/v1/code/sessions`, `/v1/code/runners`, `/v1/code/channels`, `/v1/code/marketplace` | Trasowanie do zaplecz |
| `GET /healthz`, `GET /readyz` | Zdrowie procesu i bazy danych |

Pełny opis znajduje się w dokumencie [docs/interface.md](docs/interface.md).

## Szybki start

```bash
bun install
export DANACO_GATEWAY_MASTER_KEY="$(openssl rand -hex 32)"
printf '%s' 'hasło-administratora' | bun src/main.ts users create --email admin@example.com --name Admin --admin --stdin
bun src/main.ts serve
```

W kontenerze: `docker compose up -d --build` (opis w dokumencie [docs/deployment.md](docs/deployment.md)).

## Dokumentacja

- [docs/interface.md](docs/interface.md): umowa interfejsu, kształty odpowiedzi i błędów, nagłówki dla zaplecza.
- [docs/configuration.md](docs/configuration.md): wszystkie zmienne środowiska i klucze pliku konfiguracji.
- [docs/deployment.md](docs/deployment.md): uruchomienie lokalne, kontener, compose, serwer proxy i TLS, kopie zapasowe.
- [docs/administration.md](docs/administration.md): rejestracja i logowanie, konta dostawców, plany, klucze usług, polecenia i panel.

## Struktura repozytorium

| Katalog | Zawartość |
|---|---|
| `src/` | Kod bramy: konfiguracja, baza danych i migracje, uwierzytelnianie, pośrednictwo modeli (`src/models`), trasowanie (`src/routes`), strony i panel (`src/web`), polecenia |
| `tests/` | Testy jednostkowe i integracyjne całej umowy interfejsu |
| `docs/` | Dokumentacja |
| `Dockerfile`, `compose.yaml`, `env.example`, `config.example.json` | Uruchomienie i przykłady konfiguracji |

## Rozwój

```bash
bun install
bun run typecheck   # kontrola typów (TypeScript w trybie ścisłym)
bun test            # testy; bez sieci, z bazą SQLite w pamięci
```

---

© 2026 Danaco Official [Danaco Holding Group Sp. z o.o.]. Wszelkie prawa zastrzeżone.
