#!/usr/bin/env bash
# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# https://github.com/DanacoOfficial | support@danaco-group.pl
#
# Module:           tests/postgres/test-postgres.sh
# Responsibility:   Runs the PostgreSQL tests of the gateway on a temporary instance as part of tests/run-all.sh.
# Dependencies:     tools/postgres-test.sh
# Author:           Danaco Official
# Version:          0.2.0, 2026-12-05
# License:          see the LICENSE file or https://www.danaco-group.pl

# Test PostgreSQL w zestawie `tests/run-all.sh`: wywołuje `tools/postgres-test.sh`. Brak programów PostgreSQL kończy test błędem
# z instrukcją, a nie pominięciem.
set -euo pipefail

cd "$(dirname "$0")/../.."
bash tools/postgres-test.sh
echo "test-postgres: testy PostgreSQL zakończone powodzeniem"

# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# Support: support@danaco-group.pl
