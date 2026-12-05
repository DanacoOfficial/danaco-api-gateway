<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<!-- -->
<!-- Module:           docs/deployment.md -->
<!-- Responsibility:   Describes running the gateway locally, in a container, behind a proxy, backups and updates. -->
<!-- Dependencies:     none -->
<!-- Author:           Danaco Official -->
<!-- Version:          0.2.0, 2026-12-05 -->
<!-- License:          see the LICENSE file or https://www.danaco-group.pl -->
# Uruchomienie bramy

**Status: w budowie, niewdrażana.** Brama nie jest wdrożona na żadnym serwerze, a działająca brama serwera to program Python z repozytorium `danaco-config`. Dokument opisuje uruchomienie lokalne i w kontenerze na potrzeby budowy; nie opisuje wdrożenia produkcyjnego, jednostek systemowych ani przejścia z programu Python.

Brama jest usługą sieciową napisaną w języku TypeScript dla środowiska Bun. Uruchamia się z samej konfiguracji, więc nie jest związana z żadnym serwerem. Dokument opisuje uruchomienie lokalne, w kontenerze oraz za serwerem proxy.

## Wymagania

- Bun w wersji 1.3 lub nowszej (uruchomienie bez kontenera).
- Albo Docker z pluginem Compose (uruchomienie w kontenerze).
- Opcjonalnie PostgreSQL (testy bramy przeszły na wersji 18). Domyślnie brama używa SQLite, który nie wymaga osobnego serwera.

## Uruchomienie lokalne

```bash
cd services/gateway
bun install --frozen-lockfile
export DANACO_API_GATEWAY_MASTER_KEY="$(openssl rand -hex 32)"
bun src/main.ts users create --email admin@example.com --name Admin --admin --stdin   # hasło ze standardowego wejścia
bun src/main.ts serve
```

Brama nasłuchuje domyślnie na porcie 8080 i zapisuje dane w pliku `./data/gateway.sqlite`. Klucz główny należy zachować: bez niego nie da się odczytać zapisanych poświadczeń kont dostawców po ponownym uruchomieniu.

## Kontener

Obraz buduje się poleceniem `docker build -t danaco-api-gateway services/gateway`. Plik `services/gateway/Dockerfile` jest wieloetapowy: etap budowy instaluje zależności deweloperskie i sprawdza typy, a etap końcowy zawiera wyłącznie kod źródłowy. Proces w kontenerze działa jako użytkownik nieuprzywilejowany o identyfikatorze 10001, dane trwałe leżą w wolumenie `/data`, a kontrola zdrowia wywołuje polecenie `healthcheck`, które odpytuje punkt `/readyz`.

Zmienne środowiska obrazu: `DANACO_API_GATEWAY_HOST=0.0.0.0`, `DANACO_API_GATEWAY_PORT=8080` i `DANACO_API_GATEWAY_DATABASE_URL=sqlite:/data/gateway.sqlite`. Klucz główny i pozostałe ustawienia należy dostarczyć z zewnątrz.

### Compose

Plik `deploy/compose.yaml` uruchamia bramę z wolumenem danych, kluczem głównym z sekretu, systemem plików tylko do odczytu, bez dodatkowych uprawnień jądra i z portem opublikowanym wyłącznie na interfejsie pętli zwrotnej.

```bash
mkdir -p deploy/secrets
openssl rand -hex 32 > deploy/secrets/gateway_master_key
chmod 0444 deploy/secrets/gateway_master_key  # proces w kontenerze działa jako użytkownik nieuprzywilejowany
cp .env.example deploy/.env                   # uzupełnij tylko zmienne, które mają różnić się od wartości domyślnych
docker compose -f deploy/compose.yaml up -d --build
docker compose -f deploy/compose.yaml exec gateway bun src/main.ts users create --email admin@example.com --name Admin --admin --stdin
```

Zmienne `DANACO_API_GATEWAY_IMAGE`, `DANACO_API_GATEWAY_BIND` i `DANACO_API_GATEWAY_PUBLISHED_PORT` pozwalają zmienić nazwę obrazu, adres i port publikacji. Katalog `deploy/secrets` (poza repozytorium: wpisany w `.gitignore`) powinien mieć prawa ograniczone do konta i grupy katalogu, a pliki sekretów prawa odczytu dla wszystkich, aby użytkownik 10001 mógł je odczytać.

### PostgreSQL w compose

Profil `postgres` dodaje usługę bazy danych.

```bash
openssl rand -hex 24 > deploy/secrets/gateway_db_password
chmod 0444 deploy/secrets/gateway_db_password
# w pliku deploy/.env: DANACO_API_GATEWAY_DATABASE_URL=postgres://gateway:<hasło z pliku>@db:5432/gateway
docker compose -f deploy/compose.yaml --profile postgres up -d --build
```

Brama stosuje migracje schematu przy każdym starcie, więc nie wymaga osobnego kroku inicjalizacji bazy.

## Serwer proxy i TLS

Zalecany układ to serwer proxy przed bramą, który kończy TLS, na przykład Caddy lub nginx. W takim układzie należy ustawić:

- `DANACO_API_GATEWAY_TRUST_PROXY_HEADERS=true`, aby brama odczytywała adres klienta z nagłówka `X-Forwarded-For`;
- `DANACO_API_GATEWAY_PUBLIC_URL=https://<adres publiczny>`, aby strona zatwierdzania kodu, adresy zaproszeń, atrybut `Secure` plików cookie i nagłówek HSTS wskazywały adres publiczny.

Przykładowa konfiguracja Caddy:

```text
<adres publiczny> {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
    }
}
```

Opcja `flush_interval -1` wyłącza buforowanie odpowiedzi, co jest konieczne dla strumieni SSE. Serwer proxy nie może ustawiać krótkiego limitu czasu odpowiedzi dla punktów `/v1/messages` i `/v1/code/*`, ponieważ odpowiedzi strumieniowe trwają długo. Serwer proxy powinien nadpisywać, a nie dopisywać, nagłówek `X-Forwarded-For`, aby klient nie mógł podszyć się pod inny adres.

Brama może też sama kończyć TLS: wystarczy ustawić `DANACO_API_GATEWAY_TLS_CERT_FILE` i `DANACO_API_GATEWAY_TLS_KEY_FILE`. Kontrola zdrowia kontenera wykrywa wtedy protokół HTTPS.

Adres publiczny bramy jest wartością konfiguracji po stronie Code CLI. Brama nie zakłada żadnego adresu: do czasu ustalenia adresu publicznego można uruchamiać ją pod dowolnym adresem tymczasowym.

## Kilka instancji

Brama przechowuje stan trwały w bazie danych, więc kilka instancji może korzystać z jednej bazy PostgreSQL. Stan puli kont dostawcy (blokady kont, bieżące obciążenie), limity żądań na minutę i limity równoległości są liczone w pamięci każdej instancji. Przy kilku instancjach limity działają więc osobno na każdej z nich, a limity tokenów dziennych i miesięcznych są sprawdzane na podstawie wspólnej bazy z opóźnieniem do dziesięciu sekund. Dla dokładnych limitów należy uruchomić jedną instancję.

## Kopie zapasowe i aktualizacje

- SQLite: kopię pliku `gateway.sqlite` wykonuje się poleceniem `sqlite3 gateway.sqlite ".backup kopia.sqlite"` albo przez zatrzymanie bramy i skopiowanie plików `gateway.sqlite*`.
- PostgreSQL: kopię wykonuje się poleceniem `pg_dump`.
- Klucz główny przechowuje się osobno od kopii bazy. Kopia bazy bez klucza głównego nie pozwala odczytać poświadczeń kont dostawców.
- Aktualizacja polega na wdrożeniu nowego obrazu. Migracje schematu stosują się automatycznie i są jednokierunkowe, więc przed aktualizacją należy wykonać kopię bazy.

## Dziennik i monitorowanie

Brama zapisuje na standardowe wyjście po jednym wierszu JSON na zdarzenie (`ts`, `level`, `event` i pola szczegółów). Dziennik nie zawiera tokenów, haseł ani kluczy: pola o nazwach wskazujących na sekrety są zastępowane znacznikiem, a napisy przypominające tokeny są maskowane. Punkt `/healthz` służy do sprawdzenia, że proces żyje, a `/readyz` do sprawdzenia połączenia z bazą danych.

## Testy

```bash
cd services/gateway
bun install --frozen-lockfile
bun run typecheck
bun test
```

Testy nie łączą się z siecią (blokada w `tests/offline.ts`), a pliki tymczasowe zapisują w katalogu z `TMPDIR` i usuwają po zakończeniu.

Testy działają bez sieci: dostawca modeli i zaplecza są podstawiane w pamięci, a baza danych jest bazą SQLite w pamięci. Testy na PostgreSQL uruchamiają się po ustawieniu zmiennej `TEST_POSTGRES_URL` na adres pustej bazy próbnej; test czyści schemat `public` tej bazy.

<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- Support: support@danaco-group.pl -->
