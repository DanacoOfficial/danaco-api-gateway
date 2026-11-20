<!-- Danaco Agent [danaco-agent-5-0] · Danaco Code CLI by Danaco Official -->
# Danaco API Gateway

Repozytorium bramy API Danaco. Brama jest osobnym, zdalnym serwerem pośredniczącym między aplikacją terminalową Danaco Code a modelem językowym.

## Rola

- Aplikacja terminalowa Danaco Code uwierzytelnia się przed bramą jako użytkownik Danaco i nie przechowuje tokenów modelu.
- Brama utrzymuje tokeny modelu, pulę kont oraz rotację i sama uwierzytelnia się przed modelem.
- Adres bramy jest wartością konfiguracji po stronie aplikacji; brama pozostaje zdalna i niezależna od maszyny, na której uruchomiono aplikację.

## Stan

Repozytorium zostało utworzone i oczekuje na rozpoczęcie prac.

---

© 2026 Danaco Official [Danaco Holding Group Sp. z o.o.]. Wszelkie prawa zastrzeżone.
