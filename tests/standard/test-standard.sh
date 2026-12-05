#!/usr/bin/env bash
# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# https://github.com/DanacoOfficial | support@danaco-group.pl
#
# Module:           tests/standard/test-standard.sh
# Responsibility:   Runs the tests of the layer 1 checks and the check on the repository itself.
# Dependencies:     tests/standard/test_check_project_standard.py, tools/standard/check-project-standard.py
# Author:           Danaco Official
# Version:          1.0.0, 2026-12-05
# License:          see the LICENSE file or https://www.danaco-group.pl

# Uruchamia testy kontroli standardu projektu i samą kontrolę na bieżącym repozytorium.
set -euo pipefail

cd "$(dirname "$0")/../.."
python3 -I -m unittest discover -s tests/standard -p 'test_*.py'
python3 -I tools/standard/check-project-standard.py --full

# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# Support: support@danaco-group.pl
