#!/usr/bin/env bash
# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# https://github.com/DanacoOfficial | support@danaco-group.pl
#
# Module:           tools/ci/check-commits.sh
# Responsibility:   Checks Conventional Commits and DCO sign-off of a range of commits.
# Dependencies:     git
# Author:           Danaco Official
# Version:          0.2.0, 2026-12-05
# License:          see the LICENSE file or https://www.danaco-group.pl

# Kontrola commitów zakresu: Conventional Commits 1.0.0 (typ, zakres, opis do 72 znaków) i podpis DCO.
# Użycie: check-commits.sh PODSTAWA GŁOWICA
set -euo pipefail

base=${1:?podstawa zakresu}
head=${2:?głowica zakresu}
pattern='^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9._-]+\))?!?: [^ ].*$'
failures=0

for commit in $(git rev-list --no-merges "$base..$head"); do
  subject=$(git log -1 --format=%s "$commit")
  if ! printf '%s' "$subject" | grep -Eq "$pattern" || [ "${#subject}" -gt 72 ]; then
    echo "commit $commit: temat niezgodny z Conventional Commits 1.0.0 (do 72 znaków): $subject" >&2
    failures=$((failures + 1))
  fi
  if ! git log -1 --format=%B "$commit" | grep -Eq '^Signed-off-by: .+ <.+>$'; then
    echo "commit $commit: brak podpisu DCO (Signed-off-by)" >&2
    failures=$((failures + 1))
  fi
done

if [ "$failures" -ne 0 ]; then
  exit 1
fi
echo "check-commits: commity poprawne"

# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# Support: support@danaco-group.pl
