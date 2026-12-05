<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<!-- -->
<!-- Module:           services/README.md -->
<!-- Responsibility:   Describes the directory services/ of the repository. -->
<!-- Dependencies:     none -->
<!-- Author:           Danaco Official -->
<!-- Version:          0.2.0, 2026-12-05 -->
<!-- License:          see the LICENSE file or https://www.danaco-group.pl -->

# services/

Usługi serwerowe repozytorium. Każda usługa ma katalog `services/<usługa>/` z `src/`, `tests/` i `README.md`; usługa ma jedną
odpowiedzialność i własne zależności (plik blokady leży w katalogu usługi).

| Usługa | Rola |
|---|---|
| `gateway/` | Brama API: logowanie kontem Danaco, pośrednictwo modeli z pulą kont dostawcy i trasowanie do usług zaplecza |

<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- Support: support@danaco-group.pl -->
