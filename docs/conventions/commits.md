<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<!-- -->
<!-- Module:           docs/conventions/commits.md -->
<!-- Responsibility:   Format of commit messages and DCO sign-off. -->
<!-- Dependencies:     none -->
<!-- Author:           Danaco Official -->
<!-- Version:          0.2.0, 2026-12-05 -->
<!-- License:          see the LICENSE file or https://www.danaco-group.pl -->

# Commity

Komunikaty commitów mają format [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/), a każdy
commit ma podpis DCO (Developer Certificate of Origin 1.1). Pull request sprawdza `tools/ci/check-commits.sh`.

## Format

```text
<typ>(<zakres>)[!]: <opis>

<treść>

<stopki>
Signed-off-by: Imię Nazwisko <adres e-mail>
```

## Typ

| Typ | Zastosowanie |
|---|---|
| `feat` | nowa możliwość widoczna dla użytkowników lub integratorów |
| `fix` | poprawka błędu |
| `perf` | poprawa wydajności bez zmiany zachowania |
| `refactor` | zmiana kodu bez zmiany zachowania |
| `docs` | wyłącznie dokumentacja |
| `test` | wyłącznie testy |
| `build` | konfiguracja budowy, zależności, pakowanie |
| `ci` | workflow i skrypty kontroli |
| `style` | wyłącznie formatowanie |
| `chore` | utrzymanie niepasujące do innego typu |
| `revert` | cofnięcie wcześniejszego commita; treść wskazuje cofany commit |

## Zakres

Zakres to nazwa składnika albo obszaru repozytorium (`deps`, `ci`, `docs`, `tools`, `repository`, nazwa katalogu w
`apps/`, `services/` lub `packages/`). Zakres można pominąć, gdy zmiana obejmuje wiele obszarów.

## Opis

- tryb rozkazujący angielski (`add`, `fix`, `remove`), od małej litery, bez kropki na końcu;
- pierwszy wiersz do 72 znaków.

## Treść i stopki

- treść wyjaśnia, dlaczego zmiana jest potrzebna i jak działa;
- zmiana niekompatybilna: `!` po zakresie i stopka `BREAKING CHANGE: <opis>`;
- odwołania do zgłoszeń: `Closes: #12`, `Refs: #7`;
- podpis DCO dodaje `git commit -s`.

<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- Support: support@danaco-group.pl -->
