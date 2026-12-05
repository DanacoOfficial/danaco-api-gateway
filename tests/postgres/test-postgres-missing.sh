#!/usr/bin/env bash
# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# https://github.com/DanacoOfficial | support@danaco-group.pl
#
# Module:           tests/postgres/test-postgres-missing.sh
# Responsibility:   Checks that missing PostgreSQL programs give an explicit error with instructions instead of skipping the tests.
# Dependencies:     tools/postgres-test.sh
# Author:           Danaco Official
# Version:          0.2.0, 2026-12-05
# License:          see the LICENSE file or https://www.danaco-group.pl

# Test komunikatu o braku PostgreSQL: skrypt `tools/postgres-test.sh` uruchomiony z pustym `PATH` musi zakończyć się kodem różnym od zera
# i wypisać instrukcję, a nie zakończyć się powodzeniem.
set -uo pipefail

cd "$(dirname "$0")/../.."
shell=$(command -v bash)
empty=$(mktemp -d "${TMPDIR:-/tmp}/gateway-empty-path.XXXXXX")
trap 'rm -rf "$empty"' EXIT

output=$(PATH="$empty" "$shell" tools/postgres-test.sh 2>&1)
code=$?

if [ "$code" -eq 0 ]; then
  echo "test-postgres-missing: skrypt zakończył się powodzeniem mimo braku PostgreSQL" >&2
  exit 1
fi
for expected in "BŁĄD" "initdb" "PATH" "Instrukcja"; do
  case "$output" in
    *"$expected"*) ;;
    *) echo "test-postgres-missing: komunikat nie zawiera \"$expected\": $output" >&2; exit 1 ;;
  esac
done
echo "test-postgres-missing: brak PostgreSQL jest zgłaszany jawnym błędem z instrukcją"

# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# Support: support@danaco-group.pl
