<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<!-- -->
<!-- Module:           docs/administration.md -->
<!-- Responsibility:   Describes administration of the gateway: registration, provider accounts, plans, service keys, commands and the panel. -->
<!-- Dependencies:     none -->
<!-- Author:           Danaco Official -->
<!-- Version:          0.2.0, 2026-12-05 -->
<!-- License:          see the LICENSE file or https://www.danaco-group.pl -->
# Administracja bramą

Dokument opisuje konta użytkowników, rejestrację i logowanie, konta dostawców modeli, plany i limity, klucze usług, polecenia wiersza poleceń, panel administracyjny oraz dziennik audytu.

## Model dostępu

- Panel bramy jest przeznaczony wyłącznie dla administratora Danaco. Zwykły użytkownik nie ma w nim żadnych funkcji: strony `/admin/*` odpowiadają mu kodem 403.
- Użytkownik korzysta z bramy przez silnik danaco-code. Przeglądarki używa tylko do rejestracji, logowania i zatwierdzenia kodu urządzenia (`/device`) oraz do ustawień bezpieczeństwa własnego konta (`/security`: zmiana hasła i drugi składnik TOTP).
- Użytkownik nie tworzy kluczy dostępu w przeglądarce. Tokeny do pracy automatycznej wydaje z silnika po zalogowaniu urządzenia (`POST /v1/auth/long-lived-tokens`), a unieważnia je tym samym interfejsem. Opisuje to dokument z umową interfejsu.
- Silnik uwierzytelnia się wobec bramy wyłącznie jako użytkownik Danaco. Tokeny i konta dostawców modeli należą do bramy i nigdy nie opuszczają jej bazy danych w postaci jawnej.

## Rejestracja i logowanie

Tryb rejestracji ustawia zmienna `DANACO_API_GATEWAY_REGISTRATION_MODE`.

| Tryb | Zachowanie |
|---|---|
| `invite` (domyślny) | Rejestracja na stronie `/register` wymaga jednorazowego kodu zaproszenia. Administrator tworzy zaproszenie w panelu albo poleceniem `invitations create`. Zaproszenie może być przypisane do adresu e-mail, nadawać wskazany plan i uprawnienia administratora oraz wygasa po skonfigurowanym czasie. |
| `open` | Każdy może założyć konto na stronie `/register`. Kod zaproszenia jest opcjonalny; gdy go podano, zaproszenie nadaje plan i uprawnienia. Konto dostaje plan domyślny. |
| `closed` | Strona rejestracji jest wyłączona. Konta zakłada wyłącznie administrator w panelu albo poleceniem `users create`. |

Pierwszego administratora zakłada się poleceniem, bo panel wymaga zalogowanego administratora:

```bash
bun src/main.ts users create --email admin@example.com --name Admin --admin --stdin
```

Hasło przekazuje się na standardowym wejściu (`--stdin`) albo w zmiennej środowiska wskazanej opcją `--secret-env`. Hasła nie przyjmuje się z argumentów polecenia, bo trafiałyby do historii powłoki.

Logowanie w przeglądarce odbywa się na stronie `/login` adresem e-mail i hasłem. Hasła są przechowywane jako skróty `Argon2id`. Po kilku kolejnych nieudanych próbach (`DANACO_API_GATEWAY_LOGIN_FAILURES_MAX`) konto jest blokowane na `DANACO_API_GATEWAY_LOGIN_LOCK_SECONDS`, a próby logowania z jednego adresu IP są ograniczane. Komunikat o błędnych danych jest taki sam dla nieistniejącego konta i dla błędnego hasła.

Użytkownik może włączyć drugi składnik TOTP (RFC 6238) na stronie `/security`: brama pokazuje sekret oraz adres `otpauth`, a włączenie wymaga potwierdzenia kodem z aplikacji. Po włączeniu logowanie wymaga kodu, a ten sam kod nie działa dwa razy. Sekrety TOTP są w bazie danych zaszyfrowane kluczem głównym. Jeżeli użytkownik utraci dostęp do aplikacji uwierzytelniającej, administrator wyłącza mu drugi składnik w panelu albo poleceniem `users reset-totp`, a użytkownik konfiguruje go od nowa na stronie `/security`.

Zatwierdzenie kodu urządzenia odbywa się na stronie `/device`: zalogowany użytkownik wpisuje kod pokazany przez silnik albo otwiera adres z kodem, sprawdza nazwę programu i zatwierdza albo odrzuca prośbę. Wszystkie formularze mają tokeny CSRF, a brama sprawdza nagłówek `Origin`.

## Konta dostawców modeli

Brama przechowuje tokeny i klucze dostawców modeli oraz ich rotację. Konta tworzy się wyłącznie w panelu administracyjnym (`/admin/providers`) albo poleceniem wiersza poleceń. Poświadczenie jest szyfrowane kluczem głównym i nie jest później wyświetlane.

Rodzaje kont:

| Rodzaj | Poświadczenie | Wysyłane do dostawcy jako |
|---|---|---|
| `apiKey` | Klucz interfejsu API | Nagłówek `x-api-key` |
| `token` | Token dostępu bez odnawiania | Nagłówek `Authorization: Bearer` |
| `oauth` | Token dostępu i token odnowienia | Nagłówek `Authorization: Bearer`; brama odnawia token przed końcem ważności i po odpowiedzi 401 |

Dodanie konta poleceniem:

```bash
# klucz interfejsu API
printf '%s' "$KLUCZ" | bun src/main.ts providers add --name account-1 --kind apiKey --label "konto główne" --stdin

# konto OAuth: obiekt JSON z tokenami
printf '%s' '{"access_token":"...","refresh_token":"...","expires_in":3600}' | bun src/main.ts providers add --name account-2 --kind oauth --stdin
```

Odnawianie tokenów kont `oauth` wymaga ustawienia `DANACO_API_GATEWAY_PROVIDER_OAUTH_TOKEN_URL` i `DANACO_API_GATEWAY_PROVIDER_OAUTH_CLIENT_ID`. Nazwa konta może zawierać litery, cyfry, kropki, myślniki i podkreślenia; zapis konta o istniejącej nazwie zastępuje jego poświadczenie i zdejmuje blokady.

Pozostałe polecenia: `providers list`, `providers disable <nazwa>`, `providers enable <nazwa>`, `providers clear <nazwa>` (zdejmuje blokady konta) oraz `providers remove <nazwa>`. Te same operacje są dostępne w panelu.

### Rotacja i blokady kont

Brama wybiera dla każdego żądania konto o najmniejszym zużyciu limitów, z uwzględnieniem żądań w toku i przypisania sesji głównej do konta. Po odrzuceniu żądania z przyczyny leżącej po stronie konta brama blokuje konto i ponawia próbę na kolejnym koncie:

- Odpowiedzi 401 i 403 blokują konto bezterminowo (stan `replace`). Blokada jest zapisana w bazie danych, więc przetrwa ponowne uruchomienie. Zdejmuje ją wymiana poświadczenia albo polecenie `providers clear`.
- Odmowa na poziomie organizacji daje stan `denied` i też wymaga interwencji administratora.
- Odpowiedź 429 blokuje konto lub model do terminu odnowienia limitu podanego przez dostawcę. Bez terminu stosowany jest okres domyślny, podwajany przy kolejnych odrzuceniach. Blokady terminowe są przechowywane w pamięci instancji.
- Gdy wszystkie konta są zablokowane, użytkownik dostaje odpowiedź 429 z nagłówkiem `Retry-After` do najbliższego odnowienia albo 503, gdy żadne konto nie jest użyteczne.

Brama nie wysyła żądań kontrolnych do dostawcy; stan kont wynika z odpowiedzi na żądania użytkowników. Odpowiedzi 401 i 403 blokują konto dla wszystkich użytkowników, więc na konta bramy nie należy kierować żądań próbnych.

## Plany i limity

Każdy użytkownik ma plan. Plan określa:

| Pole | Znaczenie |
|---|---|
| Żądania na minutę | Limit okna przesuwnego dla użytkownika; 0 oznacza brak limitu. |
| Żądania równoległe | Najwięcej jednocześnie obsługiwanych żądań do modeli. Nadmiar czeka w kolejce, a gdy kolejka jest pełna, dostaje 429. |
| Tokeny dziennie, tokeny miesięcznie | Limity sumy tokenów wejściowych i wyjściowych w dobie i miesiącu kalendarzowym w strefie czasu uniwersalnego; 0 oznacza brak limitu. |
| Dozwolone modele | Lista nazw modeli; pusta oznacza wszystkie. |

Plan `standard` (nazwa z `DANACO_API_GATEWAY_DEFAULT_PLAN`) jest zakładany przy pierwszym starcie z limitem 120 żądań na minutę i 8 żądań równoległych, bez limitów tokenów. Plany zapisuje się w panelu (`/admin/plans`) albo poleceniem:

```bash
bun src/main.ts plans save --name pro --rpm 500 --concurrent 20 --daily 0 --monthly 50000000 --models "model-a,model-b"
bun src/main.ts users set-plan ala@example.com pro
```

Zużycie jest zapisywane w dziennym liczniku w rozbiciu na użytkownika, konto dostawcy i model (żądania, tokeny wejściowe i wyjściowe, odczyt i zapis pamięci podręcznej). Raport: `usage --user <adres> --period RRRR-MM` albo strona `/admin/usage`.

## Klucze usług

Usługa zaplecza, która sprawdza tokeny użytkowników punktem `/v1/auth/introspect`, potrzebuje klucza usługi. Administrator tworzy go w panelu (`/admin/service-keys`) albo poleceniem `service-keys create <nazwa>`. Klucz jest widoczny tylko w chwili utworzenia i jest przechowywany jako skrót. Polecenie `service-keys revoke <nazwa>` go unieważnia.

Klucz, który brama wysyła do zaplecza przy trasowaniu (`DANACO_API_GATEWAY_BACKEND_<USŁUGA>_KEY`), jest osobnym wpisem konfiguracji bramy, a nie kluczem z tej listy.

## Polecenia wiersza poleceń

Polecenia działają bezpośrednio na bazie danych wskazanej konfiguracją, więc nie wymagają działającej bramy. Bez kontenera uruchamia się je w katalogu `services/gateway` (`bun src/main.ts <polecenie>`), w kontenerze przez `docker compose -f deploy/compose.yaml exec gateway bun src/main.ts <polecenie>`. Opcja `--json` zwraca wynik w formacie JSON.

| Polecenie | Działanie |
|---|---|
| `serve` | Uruchamia bramę. |
| `migrate` | Stosuje migracje bazy danych. |
| `config check` | Sprawdza konfigurację. |
| `users list`, `users create`, `users set-plan`, `users disable`, `users enable`, `users grant-admin`, `users revoke-admin`, `users reset-password`, `users reset-totp`, `users revoke-access` | Zarządzanie użytkownikami. Polecenie `revoke-access` kończy sesje oraz unieważnia tokeny i tokeny długoterminowe. |
| `invitations list`, `invitations create [--email] [--plan] [--admin] [--ttl-hours]`, `invitations revoke <id>` | Zaproszenia. |
| `tokens list [--user]`, `tokens revoke <id>` | Tokeny długoterminowe użytkowników; `tokens revoke` unieważnia dowolny token po identyfikatorze. |
| `providers list`, `providers add`, `providers remove`, `providers disable`, `providers enable`, `providers clear` | Konta dostawców. |
| `plans list`, `plans save` | Plany i limity. |
| `service-keys list`, `service-keys create`, `service-keys revoke` | Klucze usług. |
| `backends list` | Stan skonfigurowanych zaplecz (bez kluczy). |
| `usage [--user] [--period]` | Zużycie. |
| `audit [--limit] [--action]` | Dziennik audytu. |

## Panel administracyjny

Panel jest dostępny pod adresem `/admin` dla zalogowanego administratora i zawiera strony: użytkownicy, zaproszenia, tokeny długoterminowe, konta dostawców (z blokadami i zużyciem okien limitów), plany i limity, zaplecza (tylko odczyt; adresy ustawia się w konfiguracji), klucze usług, zużycie i dziennik audytu. Każda operacja zmieniająca stan wymaga tokenu CSRF i zapisuje wpis audytu. Sekrety nie są nigdy wyświetlane ponownie po utworzeniu.

## Dziennik audytu

Brama zapisuje w bazie danych wpisy audytu dla zdarzeń: logowanie udane i nieudane, rejestracja, zatwierdzenie i odrzucenie kodu urządzenia, wydanie i unieważnienie tokenów (w tym wykrycie ponownego użycia tokenu odnowienia), zmiany haseł i drugiego składnika oraz wszystkie operacje administracyjne. Wpis zawiera czas, autora, zdarzenie, cel, szczegóły i adres IP, ale nigdy sekret. Dziennik przegląda się w panelu (`/admin/audit`) albo poleceniem `audit`.

## Zasady bezpieczeństwa

- Tokeny są krótkotrwałe: token dostępu ważny jest domyślnie godzinę i jest odnawiany jednorazowym tokenem odnowienia. Ponowne użycie tokenu odnowienia unieważnia całą rodzinę tokenów.
- Brama przechowuje skróty tokenów, haseł, kodów urządzeń, zaproszeń i kluczy usług. Poświadczenia kont dostawców i sekrety TOTP są szyfrowane kluczem głównym.
- Dziennik zdarzeń maskuje sekrety, a odpowiedzi błędów nie ujawniają szczegółów wewnętrznych.
- Odpowiedzi dla klienta nie zawierają nagłówków dostawcy identyfikujących organizację ani nagłówków limitów kont.
- Pliki cookie sesji mają atrybuty `HttpOnly` i `SameSite=Lax`, a przy adresie publicznym z HTTPS także `Secure`.
- Tokeny CSRF, kontrola nagłówka `Origin` oraz ograniczanie częstotliwości żądań nieuwierzytelnionych chronią strony przeglądarkowe przed nadużyciami.

<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- Support: support@danaco-group.pl -->
