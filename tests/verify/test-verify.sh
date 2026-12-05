#!/usr/bin/env bash
# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# https://github.com/DanacoOfficial | support@danaco-group.pl
#
# Module:           tests/verify/test-verify.sh
# Responsibility:   Runs the tests of the local full verification.
# Dependencies:     tests/verify/test_verify.py, tools/verify/verify.py
# Author:           Danaco Official
# Version:          1.0.0
# License:          see the LICENSE file or https://www.danaco-group.pl

# Uruchamia testy pełnej weryfikacji lokalnej.
set -euo pipefail

cd "$(dirname "$0")/../.."
python3 -I -m unittest discover -s tests/verify -p 'test_*.py'

# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# Support: support@danaco-group.pl
