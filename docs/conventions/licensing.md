<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<!-- -->
<!-- Module:           docs/conventions/licensing.md -->
<!-- Responsibility:   License and producer headers of files. -->
<!-- Dependencies:     none -->
<!-- Author:           Danaco Official -->
<!-- Version:          0.2.0, 2026-12-05 -->
<!-- License:          see the LICENSE file or https://www.danaco-group.pl -->

# Licencja i nagłówki plików

## Licencja

Repozytorium jest własnością Danaco Holding Group Sp. z o.o.; obowiązuje zapis „All rights reserved” z pliku `LICENSE`.
Nie nadaje się żadnej licencji na kopiowanie, zmienianie ani rozpowszechnianie. Komponenty osób trzecich zachowują własne
licencje; ich nazwy, wersje i źródła wymienia `NOTICE`.

## Nagłówek pliku

Każdy plik tekstowy, który ma składnię komentarza, zaczyna się nagłówkiem producenta (po wierszu `#!` albo deklaracji
kodowania, jeśli występuje):

```text
Copyright (c) <rok> Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
https://github.com/DanacoOfficial | support@danaco-group.pl

Module:           <ścieżka pliku>
Responsibility:   <za co odpowiada plik, jedno zdanie>
Dependencies:     <zależności albo none>
Author:           Danaco Official
Version:          <wersja>, <RRRR-MM-DD>
License:          see the LICENSE file or https://www.danaco-group.pl
```

Każdy wiersz jest komentarzem w składni pliku (`#`, `<!-- -->`, `//`, `/* */`, `--`).

Każdy plik źródłowy, skrypt, plik konfiguracji z komentarzami i dokument ma pełny nagłówek z sześcioma polami. Nagłówek stoi na
początku pliku, po wierszu `#!`, wierszu kodowania, bloku front matter, `<!DOCTYPE>` albo deklaracji XML, jeśli plik je zawiera.

## Stopka

Każdy plik z nagłówkiem kończy się stopką z trzech wierszy komentarza w składni pliku: prawa autorskie, warunki licencji i kontakt
wsparcia (`Support: support@danaco-group.pl`).

## Pliki bez nagłówka

`LICENSE`, `NOTICE`, pliki binarne, pliki JSON, pliki wygenerowane i zminimalizowane oraz pliki zewnętrzne (`vendor`, blokady
zależności) nie mają nagłówka; wykaz wyłączeń leży w polu `header_exempt` pliku `.github/project-standard.json`. Kontrolę wykonuje reguła
`headers.required` kontroli `tools/standard/check-project-standard.py` (pre-commit: pliki zmieniane, pre-push i pełna weryfikacja: wszystkie
pliki). Brakujące nagłówki i stopki uzupełnia `python3 -I tools/standard/add-headers.py` (podgląd) i `--write` (zapis).

<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- Support: support@danaco-group.pl -->
