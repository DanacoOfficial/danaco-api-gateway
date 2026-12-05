#!/usr/bin/env bash
# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# https://github.com/DanacoOfficial | support@danaco-group.pl
#
# Module:           tests/gateway/test-gateway.sh
# Responsibility:   Runs the type check and the tests of the gateway service in an isolated temporary directory.
# Dependencies:     bun, services/gateway
# Author:           Danaco Official
# Version:          0.2.0, 2026-12-05
# License:          see the LICENSE file or https://www.danaco-group.pl

# Test usługi bramy: kontrola typów i testy `bun test` z własnym katalogiem tymczasowym. Katalog jest usuwany po teście,
# a pliki zostawione przez testy w tym katalogu (poza pamięcią podręczną kompilatora) powodują błąd testu.
set -euo pipefail

cd "$(dirname "$0")/../../services/gateway"
command -v bun >/dev/null 2>&1 || { echo "test-gateway: brak programu bun" >&2; exit 1; }

workdir=$(mktemp -d "${TMPDIR:-/tmp}/gateway-test-run.XXXXXX")
trap 'rm -rf "$workdir"' EXIT

[ -d node_modules ] || { echo "test-gateway: brak node_modules; wykonaj najpierw: bun install --frozen-lockfile" >&2; exit 1; }
TMPDIR="$workdir" bun run typecheck
leftovers_before=$(find "$workdir" -mindepth 1 | wc -l)
TMPDIR="$workdir" bun test
leftovers_after=$(find "$workdir" -mindepth 1 | wc -l)

if [ "$leftovers_after" -ne "$leftovers_before" ]; then
  echo "test-gateway: testy zostawiły pliki w katalogu tymczasowym:" >&2
  find "$workdir" -mindepth 1 >&2
  exit 1
fi
echo "test-gateway: kontrola typów i testy usługi zakończone powodzeniem"

# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# Support: support@danaco-group.pl
