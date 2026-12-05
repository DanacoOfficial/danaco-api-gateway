<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- https://github.com/DanacoOfficial | support@danaco-group.pl -->
<!-- -->
<!-- Module:           docs/interface.md -->
<!-- Responsibility:   Describes the interface contract of the gateway: endpoints, response and error shapes, backend headers. -->
<!-- Dependencies:     none -->
<!-- Author:           Danaco Official -->
<!-- Version:          0.2.0, 2026-12-05 -->
<!-- License:          see the LICENSE file or https://www.danaco-group.pl -->
# Umowa interfejsu danaco-code

Dokument opisuje interfejs HTTP, który brama udostępnia silnikowi danaco-code oraz usługom zaplecza. Silnik zna tylko jedną domenę, czyli adres bramy, i pobiera wszystko spod ścieżek `/v1/*`. Każde żądanie niesie nagłówek `Authorization: Bearer <token>`, z wyjątkiem żądań rozpoczynających logowanie i odnawiających token.

## Konwencje

- Treści żądań i odpowiedzi mają format JSON, a kodowanie znaków to UTF-8.
- Znaczniki czasu w odpowiedziach są napisami w formacie ISO 8601 w strefie czasu uniwersalnego. Wyjątek stanowi pole `expires_in`, które jest liczbą sekund.
- Tokeny mają przedrostki rodzaju: `dnc_at_` (token dostępu), `dnc_rt_` (token odnowienia), `dnc_lt_` (token długoterminowy), `dnc_dc_` (kod urządzenia), `dnc_sk_` (klucz usługi), `dnc_i_` (kod zaproszenia). Brama przechowuje wyłącznie skróty tokenów, więc jawna wartość jest widoczna tylko w odpowiedzi, która ją tworzy.
- Błędy punktów `/v1/auth/device`, `/v1/auth/token` i `/v1/auth/refresh` mają kształt zgodny z RFC 8628: pole `error` zawiera kod tekstowy. Błędy punktów modeli mają kształt interfejsu Messages: `{"type":"error","error":{"type":"...","message":"..."}}`. Pozostałe błędy mają jednolitą kopertę opisaną niżej.

### Koperta błędu bramy

```json
{
  "type": "error",
  "error": { "type": "service_unavailable", "code": "service_unavailable", "message": "Usługa sessions nie jest skonfigurowana w bramie", "service": "sessions" },
  "code": "service_unavailable",
  "service": "sessions"
}
```

Kod maszynowy znajduje się zarówno w polu `code`, jak i w polu `error.code`. Pola dodatkowe, takie jak `service`, są powtórzone na poziomie głównym i w obiekcie `error`.

## Logowanie urządzenia

Przebieg opiera się na RFC 8628 i składa się z czterech kroków.

1. Silnik wywołuje `POST /v1/auth/device` z opcjonalnym polem `client_name`. Brama zwraca:

   ```json
   {
     "device_code": "dnc_dc_...",
     "user_code": "BCDF-GHJK",
     "verification_uri": "https://adres-bramy/device",
     "verification_uri_complete": "https://adres-bramy/device?user_code=BCDF-GHJK",
     "interval": 5,
     "expires_in": 600
   }
   ```

   Adres `verification_uri` pochodzi z konfiguracji (`DANACO_API_GATEWAY_PUBLIC_URL`). Gdy adres publiczny nie jest ustawiony, brama wyprowadza go z adresu żądania.
2. Użytkownik otwiera `verification_uri` w przeglądarce, loguje się kontem Danaco i zatwierdza albo odrzuca kod.
3. Silnik co `interval` sekund wywołuje `POST /v1/auth/token` z ciałem `{"device_code": "..."}`. Do czasu rozstrzygnięcia odpowiedź ma kod stanu 400 i ciało `{"error":"authorization_pending"}`. Pozostałe możliwe wartości pola `error` to `slow_down` (odpytywanie jest zbyt częste, a odstęp zostaje zwiększony o pięć sekund), `expired_token` (kod jest nieznany, wygasł albo został już wykorzystany) oraz `access_denied`.
4. Po zatwierdzeniu odpowiedź ma kod stanu 200:

   ```json
   {
     "access_token": "dnc_at_...",
     "refresh_token": "dnc_rt_...",
     "token_type": "Bearer",
     "expires_in": 3600,
     "user": { "id": "...", "email": "ala@example.com", "name": "Ala", "plan": "standard" }
   }
   ```

   Kod urządzenia można wymienić na tokeny tylko raz.

## Odnawianie i wylogowanie

- `POST /v1/auth/refresh` z ciałem `{"refresh_token": "..."}` zwraca nową parę tokenów w kształcie odpowiedzi z kroku 4. Token odnowienia jest jednorazowy. Ponowne użycie już wykorzystanego tokenu odnowienia unieważnia całą rodzinę tokenów danego logowania, ponieważ oznacza ono możliwy wyciek. Nieważny token daje kod stanu 401 i ciało `{"error":"invalid_grant","error_description":"..."}`.
- `POST /v1/auth/logout` z tokenem dostępu w nagłówku unieważnia rodzinę tokenów tego logowania. Opcjonalne pole `refresh_token` w ciele unieważnia także wskazaną rodzinę. Odpowiedź ma postać `{"ok":true}`. Wylogowanie nie unieważnia tokenów długoterminowych.
- `GET /v1/auth/me` zwraca `{"id","email","name","plan"}` użytkownika, do którego należy token.

## Tokeny długoterminowe

Tokeny długoterminowe służą do pracy automatycznej na maszynach bez człowieka, na przykład w zadaniach systemów ciągłej integracji. Użytkownik nie tworzy ich w panelu bramy, tylko wydaje je z silnika po zalogowaniu urządzenia.

| Punkt | Opis |
|---|---|
| `POST /v1/auth/long-lived-tokens` | Wydaje token. Wymaga tokenu dostępu z logowania urządzenia; token długoterminowy nie może wydać kolejnego. Ciało jest opcjonalne: `name` (opis do 80 znaków) i `expires_in_days` (domyślnie token nie wygasa). Odpowiedź: `{"token","id","name","created_at","expires_at"}`. Wartość `token` jest widoczna tylko w tej odpowiedzi. |
| `GET /v1/auth/long-lived-tokens` | Zwraca własne aktywne tokeny bez ich wartości: `{"tokens":[{"id","name","created_at","last_used_at","expires_at"}]}`. |
| `DELETE /v1/auth/long-lived-tokens/<id>` | Unieważnia własny token. Odpowiedź `{"ok":true}` albo 404, gdy token nie istnieje lub należy do kogoś innego. |

Token długoterminowy działa jako `Authorization: Bearer` we wszystkich usługach bramy do czasu unieważnienia. Użytkownik unieważnia własne tokeny punktem `DELETE`, a administrator może unieważnić każdy token w panelu albo poleceniem `tokens revoke`. Wyłączenie konta użytkownika unieważnia wszystkie jego tokeny.

## Introspekcja dla usług zaplecza

`POST /v1/auth/introspect` pozwala usłudze zaplecza sprawdzić token użytkownika. Punkt jest dostępny wyłącznie dla usług z kluczem usługi, który administrator tworzy poleceniem `service-keys create`. Klucz usługi przekazuje się w nagłówku `Authorization: Bearer <klucz usługi>`, a sprawdzany token w ciele: `{"token": "dnc_at_..."}`.

```json
{ "active": true, "user_id": "...", "scopes": ["models", "code"], "expires_at": "2026-11-21T17:00:00.000Z" }
```

Dla tokenu nieznanego, wygasłego albo unieważnionego odpowiedź ma postać `{"active": false}`. Pole `expires_at` ma wartość `null` dla tokenu długoterminowego bez terminu. Token użytkownika nie zastępuje klucza usługi: żądanie bez klucza usługi albo z kluczem unieważnionym dostaje kod stanu 401.

## Modele

- `POST /v1/messages` jest zgodny z interfejsem Messages, w tym z odpowiedzią strumieniową SSE (`"stream": true`). Brama wybiera konto dostawcy z puli, podstawia jego poświadczenie, ponawia próbę na kolejnym koncie po odrzuceniu z przyczyny leżącej po stronie konta i zlicza zużycie tokenów na użytkownika i model. Odpowiedź strumieniowa jest przekazywana bez buforowania. Wymaga zakresu `models`.
- `GET /v1/models` zwraca listę modeli w formacie interfejsu Messages: z konfiguracji bramy, gdy lista jest ustawiona (`DANACO_API_GATEWAY_MODELS`), a w przeciwnym razie z odpowiedzi dostawcy.

Silnik może dodać opcjonalne nagłówki, które brama odczytuje i nie przekazuje dostawcy:

| Nagłówek | Znaczenie |
|---|---|
| `X-Danaco-Role` | Wartość `background` oznacza pracę w tle; brak nagłówka lub inna wartość oznacza sesję główną. Rola wpływa na wybór konta. |
| `X-Danaco-Session-Id` | Identyfikator sesji (od 8 do 64 znaków), dzięki któremu sesja główna zachowuje to samo konto dostawcy. |

### Błędy związane z limitami

| Sytuacja | Odpowiedź |
|---|---|
| Przekroczony limit żądań na minutę lub żądań równoległych z planu | 429, `rate_limit_error`, nagłówek `Retry-After` |
| Wyczerpany dzienny albo miesięczny limit tokenów planu | 429, `rate_limit_error`, nagłówek `Retry-After` wskazuje początek kolejnego dnia lub miesiąca |
| Model spoza listy dozwolonych modeli planu | 403, `permission_error` |
| Wszystkie konta dostawcy osiągnęły limit | 429, `rate_limit_error`, nagłówek `Retry-After` do najbliższego odnowienia |
| Żadne konto dostawcy nie jest użyteczne albo nie skonfigurowano kont | 503, `overloaded_error` albo `api_error` |
| Treść żądania większa niż dopuszczalna | 413 |

## Trasowanie do usług zaplecza

Brama sprawdza token, dodaje nagłówki tożsamości użytkownika i przekazuje żądanie wraz z treścią do zaplecza, a odpowiedź zaplecza wraca do klienta jako strumień. Ścieżka i zapytanie są przekazywane bez zmian, więc zaplecze obsługuje te same ścieżki `/v1/code/*`. Wymagany jest zakres `code`.

| Ścieżka | Usługa | Zmienna adresu |
|---|---|---|
| `/v1/code/mcp`, `/v1/code/files/*` | `mcp` | `DANACO_API_GATEWAY_BACKEND_MCP_URL` |
| `/v1/code/components/*` | `components` | `DANACO_API_GATEWAY_BACKEND_COMPONENTS_URL` |
| `/v1/code/environments` | `environments` | `DANACO_API_GATEWAY_BACKEND_ENVIRONMENTS_URL` |
| `/v1/code/sessions` | `sessions` | `DANACO_API_GATEWAY_BACKEND_SESSIONS_URL` |
| `/v1/code/runners` | `runners` | `DANACO_API_GATEWAY_BACKEND_RUNNERS_URL` |
| `/v1/code/channels` | `channels` | `DANACO_API_GATEWAY_BACKEND_CHANNELS_URL` |
| `/v1/code/marketplace` | `marketplace` | `DANACO_API_GATEWAY_BACKEND_MARKETPLACE_URL` |

Przedrostek ścieżki obejmuje także podścieżki, na przykład `/v1/code/sessions/abc`.

### Nagłówki przekazywane do zaplecza

Brama usuwa z żądania klienta nagłówki `Authorization`, `Cookie`, wszystkie nagłówki z przedrostkiem `X-Danaco-` oraz `X-Forwarded-For`, a następnie ustawia własne:

| Nagłówek | Wartość |
|---|---|
| `Authorization` | `Bearer <klucz usługi zaplecza>` z konfiguracji bramy; pomijany, gdy klucz nie jest ustawiony |
| `X-Danaco-User-Id` | Identyfikator użytkownika |
| `X-Danaco-User-Email` | Adres e-mail użytkownika |
| `X-Danaco-User-Plan` | Nazwa planu użytkownika |
| `X-Danaco-Scopes` | Zakresy tokenu rozdzielone spacjami |
| `X-Danaco-Request-Id` | Identyfikator żądania; powtórzony w odpowiedzi |
| `X-Forwarded-For` | Adres klienta ustalony przez bramę |

Zaplecze powinno ufać tym nagłówkom wyłącznie wtedy, gdy żądanie przyszło z bramy, czyli z poprawnym kluczem usługi w nagłówku `Authorization`, i nie powinno być osiągalne bezpośrednio z sieci publicznej.

### Błędy trasowania

| Sytuacja | Odpowiedź |
|---|---|
| Zaplecze danej ścieżki nie jest skonfigurowane | 503, kod `service_unavailable`, pole `service` z nazwą usługi |
| Zaplecze nie odpowiada | 502, kod `backend_unreachable`, pole `service` |
| Zaplecze nie odpowiedziało w limicie czasu | 504, kod `backend_timeout`, pole `service` |
| Brak ważnego tokenu | 401, nagłówek `WWW-Authenticate: Bearer` |
| Token bez zakresu `code` | 403, kod `insufficient_scope` |

Limit czasu dotyczy oczekiwania na nagłówki odpowiedzi zaplecza (`DANACO_API_GATEWAY_BACKEND_<USŁUGA>_TIMEOUT_SECONDS`, domyślnie 300 sekund). Po otrzymaniu nagłówków treść odpowiedzi może płynąć bez ograniczenia czasu.

## Punkty pomocnicze

| Punkt | Opis |
|---|---|
| `GET /healthz` | Sprawdza, że proces działa. Nie wymaga uwierzytelnienia. |
| `GET /readyz` | Sprawdza połączenie z bazą danych. Zwraca 503, gdy baza jest niedostępna. |
| `/device`, `/login`, `/register`, `/security` | Strony przeglądarkowe użytkownika opisane w dokumencie o administracji. |
| `/admin/*` | Panel administracyjny, dostępny wyłącznie dla administratora. |

## Zakresy tokenów

Tokeny dostępu, odnowienia i długoterminowe niosą zakresy `models` (punkty modeli) oraz `code` (trasowanie do zaplecza). Punkty `/v1/auth/*` nie wymagają zakresu.

<!-- Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved. -->
<!-- Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl -->
<!-- Support: support@danaco-group.pl -->
