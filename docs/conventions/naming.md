<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<!-- -->
<!-- Module:           docs/conventions/naming.md -->
<!-- Responsibility:   Language and rules of naming. -->
<!-- Dependencies:     none -->
<!-- Author:           Danaco Official -->
<!-- Version:          0.2.0, 2026-12-05 -->
<!-- License:          see the LICENSE file or https://www.danaco-group.pl -->

# Nazewnictwo

## Język

- po angielsku: nazwy plików i katalogów, identyfikatory w kodzie, klucze konfiguracji, zmienne środowiska, flagi,
  trasy i pola JSON;
- po polsku: komentarze, dokumentacja i teksty interfejsu.

## Zasady

- nazwa opisuje funkcję albo zawartość; nie używa metafor, własnych skrótów ani kodów;
- pliki i katalogi: małe litery, cyfry i myślniki (`check-headers.sh`, `release-notes.md`); wyjątki wynikają z narzędzia
  (`README.md`, `LICENSE`, `CHANGELOG.md`, `CODEOWNERS`);
- zmienne środowiska: `WIELKIE_LITERY_Z_PODKREŚLNIKAMI` po angielsku, z przedrostkiem projektu, gdy mogą kolidować;
- repozytorium i katalog projektu: `danaco-<nazwa>`, małe litery i myślniki;
- gałęzie: `<typ>/<opis>`; tagi wydań: `v<MAJOR>.<MINOR>.<PATCH>`;
- etykiety interfejsu są krótkie i opisują działanie.

## Kontrola

Walidatory `naming_guard.py` i `style_guard.py` serwera Danaco sprawdzają nazwy i komentarze zmienianych plików.

<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- Support: support@danaco-group.pl -->
