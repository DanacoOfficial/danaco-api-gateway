#!/usr/bin/env bash
# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# https://github.com/DanacoOfficial | support@danaco-group.pl
#
# Module:           tests/repository/test-layout.sh
# Responsibility:   Checks the layout of the repository against the template and its profile.
# Dependencies:     tools/standard/check-project-standard.py
# Author:           Danaco Official
# Version:          0.2.0, 2026-12-05
# License:          see the LICENSE file or https://www.danaco-group.pl

# Test zgodności repozytorium z szablonem Danaco: pliki wymagane, katalogi profilu, nagłówki i brak niedozwolonych katalogów.
set -euo pipefail

cd "$(dirname "$0")/../.."
profile="usluga"
required_directories="services deploy docs tests"
failures=0

fail() {
  echo "test-layout: $1" >&2
  failures=$((failures + 1))
}

required_files="README.md CONTRIBUTING.md SECURITY.md CHANGELOG.md LICENSE NOTICE CODE_OF_CONDUCT.md .gitignore .editorconfig .gitattributes .github/CODEOWNERS .github/PULL_REQUEST_TEMPLATE.md .githooks/pre-commit .githooks/pre-push docs/conventions/commits.md .github/project-standard.json tools/standard/check-project-standard.py tools/verify/verify.py .github/verify.json"

for file in $required_files; do
  [ -s "$file" ] || fail "brak pliku albo plik pusty: $file"
done
for directory in $required_directories; do
  [ -d "$directory" ] || fail "brak katalogu wymaganego przez profil $profile: $directory"
done
grep -q "All rights reserved" LICENSE || fail "LICENSE nie zawiera zapisu All rights reserved"
grep -Eq '^\* +@' .github/CODEOWNERS || fail "CODEOWNERS bez właściciela dla wszystkich plików"
for forbidden in materials artifacts; do
  [ ! -e "$forbidden" ] || fail "katalog niedozwolony w repozytorium: $forbidden"
done
python3 -I tools/standard/check-project-standard.py --full --mode block >/dev/null || fail "repozytorium niezgodne ze standardem projektu (tools/standard/check-project-standard.py)"

if [ "$failures" -ne 0 ]; then
  exit 1
fi
echo "test-layout: układ repozytorium zgodny z profilem $profile"

# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# Support: support@danaco-group.pl
