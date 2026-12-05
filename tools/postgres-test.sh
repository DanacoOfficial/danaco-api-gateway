#!/usr/bin/env bash
# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# https://github.com/DanacoOfficial | support@danaco-group.pl
#
# Module:           tools/postgres-test.sh
# Responsibility:   Runs the PostgreSQL tests of the gateway on a temporary local instance and removes the instance afterwards.
# Dependencies:     initdb, pg_ctl, psql, bun, services/gateway
# Author:           Danaco Official
# Version:          0.2.0, 2026-12-05
# License:          see the LICENSE file or https://www.danaco-group.pl

# Uruchamia testy PostgreSQL (`services/gateway/tests/postgres.integration.ts`) na tymczasowej instancji: katalog danych powstaje w
# katalogu tymczasowym (`TMPDIR`), serwer nasłuchuje wyłącznie na pętli zwrotnej na wolnym porcie, a po teście instancja jest zatrzymywana
# i katalog usuwany. Programy `initdb`, `pg_ctl` i `psql` muszą być w `PATH`.
set -uo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
for program in initdb pg_ctl psql bun python3; do
  if ! command -v "$program" >/dev/null 2>&1; then
    {
      echo "postgres-test: BŁĄD: brak programu $program w PATH, więc testów PostgreSQL nie można uruchomić (nie są pomijane)."
      echo "Instrukcja: zainstaluj serwer PostgreSQL (programy initdb, pg_ctl i psql) albo dodaj do PATH katalog z tymi programami,"
      echo "na przykład: PATH=<katalog programów PostgreSQL>:\$PATH bash tools/postgres-test.sh; wymagane są też programy bun i python3."
    } >&2
    exit 1
  fi
done

directory=$(mktemp -d "${TMPDIR:-/tmp}/gateway-postgres.XXXXXX")
cleanup() {
  pg_ctl -D "$directory/data" -m immediate stop >/dev/null 2>&1
  rm -rf "$directory"
}
trap cleanup EXIT

port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
user=gwtest
database=gwtest
initdb -D "$directory/data" -A trust -U "$user" --no-sync >"$directory/initdb.log" 2>&1 || { tail -n 5 "$directory/initdb.log" >&2; exit 1; }
pg_ctl -D "$directory/data" -l "$directory/server.log" -w \
  -o "-c listen_addresses=127.0.0.1 -p $port -c unix_socket_directories= -c fsync=off" start >"$directory/start.log" 2>&1 \
  || { tail -n 5 "$directory/start.log" "$directory/server.log" >&2; exit 1; }
psql -h 127.0.0.1 -p "$port" -U "$user" -d postgres -qc "create database $database" >/dev/null

cd "$root/services/gateway"
DANACO_API_GATEWAY_TEST_POSTGRES_URL="postgres://$user@127.0.0.1:$port/$database" bun test ./tests/postgres.integration.ts

# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# Support: support@danaco-group.pl
