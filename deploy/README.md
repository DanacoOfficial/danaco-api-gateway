<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<!-- -->
<!-- Module:           deploy/README.md -->
<!-- Responsibility:   Describes the directory deploy/ of the repository. -->
<!-- Dependencies:     none -->
<!-- Author:           Danaco Official -->
<!-- Version:          0.2.0, 2026-12-05 -->
<!-- License:          see the LICENSE file or https://www.danaco-group.pl -->

# deploy/

Pliki uruchomienia usługi. Projekt nie jest wdrożony na serwerze, więc nie ma jeszcze przepisu wydania `release.conf` ani `steps/`;
powstaną razem z pierwszym elementem wydawanym na serwerze.

| Plik | Rola |
|---|---|
| `compose.yaml` | Uruchomienie bramy w kontenerze, opcjonalnie z PostgreSQL (profil `postgres`); budowa z `services/gateway/Dockerfile` |
| `config.example.json` | Przykład pliku konfiguracji JSON wskazywanego zmienną `DANACO_API_GATEWAY_CONFIG` |

Uruchomienie: skopiuj `.env.example` do `deploy/.env`, utwórz pliki sekretów w `deploy/secrets/` (poza repozytorium) i wykonaj
`docker compose -f deploy/compose.yaml up -d --build`. Opis w `docs/deployment.md`.

<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- Support: support@danaco-group.pl -->
