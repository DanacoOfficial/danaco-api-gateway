// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/web/pages.ts
// Responsibility:   Browser pages: login, registration, device approval and account security.
// Dependencies:     ../context.ts, ../crypto.ts, ../store.ts, ../util.ts, ./admin.ts, ./html.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł obsługuje strony przeglądarkowe bramy dostępne dla użytkowników: logowanie, rejestrację,
// zatwierdzanie kodu urządzenia oraz ustawienia bezpieczeństwa konta (hasło i drugi składnik TOTP).
// Panel administracyjny jest dostępny wyłącznie dla administratora i jest obsługiwany w osobnym
// module. Formularze są chronione tokenem CSRF oraz kontrolą nagłówka Origin, a plik cookie sesji
// ma atrybuty HttpOnly i SameSite.

import { createHmac } from "node:crypto";
import type { AppContext } from "../context.ts";
import { totpUri } from "../crypto.ts";
import type { UserRecord, WebSession } from "../store.ts";
import { GatewayError, nowSeconds, readLimited, safeEqual } from "../util.ts";
import { handleAdmin } from "./admin.ts";
import { csrfField, html, page } from "./html.ts";
import type { Flash } from "./html.ts";

const COOKIE = "dnc_session";

/** Interfejs opisuje żądanie strony wraz z ustalonym adresem klienta, sesją i danymi formularza. */
interface WebRequest {
  ctx: AppContext;
  request: Request;
  url: URL;
  ip: string;
  origin: string;
  session?: { user: UserRecord; session: WebSession };
  cookie?: string;
  form: URLSearchParams;
}

/** Typ opisuje funkcję ustalającą adres źródłowy bramy widoczny dla klienta. */
type OriginResolver = (ctx: AppContext, request: Request) => string;

/** Funkcja rozdziela nagłówek `Cookie` na pary nazwa-wartość. */
function parseCookies(header: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  for (const item of (header ?? "").split(";")) {
    const index = item.indexOf("=");
    if (index > 0) result[item.slice(0, index).trim()] = decodeURIComponent(item.slice(index + 1).trim());
  }
  return result;
}

/** Funkcja buduje odpowiedź przekierowania na wskazany adres. */
function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 303, headers: { location, "cache-control": "no-store", ...headers } });
}

/** Funkcja zwraca bezpieczny adres powrotu: wyłącznie ścieżka względna w obrębie bramy. */
function safeNext(value: string | null | undefined): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\") || /[\r\n]/.test(value)) return "/";
  return value;
}

/** Funkcja rozstrzyga, czy ciasteczko sesji ma atrybut `Secure`: gdy brama działa przez HTTPS albo za zaufanym serwerem proxy. */
function secureCookies(wr: Pick<WebRequest, "ctx" | "request" | "url">): boolean {
  if (wr.ctx.config.server.publicUrl.startsWith("https://") || wr.ctx.config.server.tlsCertFile !== "") return true;
  if (wr.ctx.config.server.trustProxyHeaders && wr.request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https") return true;
  return wr.url.protocol === "https:";
}

/** Funkcja buduje wartość nagłówka `Set-Cookie` dla ciasteczka sesji. */
function sessionCookie(wr: WebRequest, value: string, maxAge: number): string {
  return `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureCookies(wr) ? "; Secure" : ""}`;
}

/** Funkcja wystawia bezstanowy token CSRF dla formularzy przed zalogowaniem: czas wystawienia i podpis HMAC. */
function anonymousCsrf(ctx: AppContext): string {
  const stamp = String(nowSeconds());
  const signature = createHmac("sha256", ctx.config.masterKey).update(`csrf:${stamp}`).digest("base64url");
  return `${stamp}.${signature}`;
}

/** Funkcja sprawdza bezstanowy token CSRF: format, wiek i podpis HMAC. */
function anonymousCsrfValid(ctx: AppContext, token: string): boolean {
  const [stamp, signature] = token.split(".");
  if (!stamp || !signature || !/^\d+$/.test(stamp)) return false;
  if (nowSeconds() - Number(stamp) > ctx.config.tokens.formMaxAgeSeconds) return false;
  return safeEqual(createHmac("sha256", ctx.config.masterKey).update(`csrf:${stamp}`).digest("base64url"), signature);
}

/** Funkcja sprawdza token CSRF formularza względem sesji albo, bez sesji, względem tokenu bezstanowego. */
function checkCsrf(wr: WebRequest): void {
  const given = wr.form.get("csrf") ?? "";
  const valid = wr.session ? wr.ctx.auth.csrfMatches(wr.session.session.csrf, given) : anonymousCsrfValid(wr.ctx, given);
  if (!valid) throw new GatewayError(403, "invalid_csrf", "Formularz wygasł albo jest nieprawidłowy. Odśwież stronę i spróbuj ponownie.");
}

/** Funkcja odrzuca żądania modyfikujące, których nagłówek Origin wskazuje inny host niż host bramy. */
function checkOrigin(wr: WebRequest): void {
  const origin = wr.request.headers.get("origin");
  if (!origin) return;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new GatewayError(403, "invalid_origin", "Nagłówek Origin jest niepoprawny");
  }
  const expected = new URL(wr.origin).host;
  const forwarded = wr.ctx.config.server.trustProxyHeaders ? wr.request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() : undefined;
  if (originHost !== expected && originHost !== wr.url.host && originHost !== forwarded) throw new GatewayError(403, "invalid_origin", "Żądanie pochodzi z innego źródła niż brama");
}

/** Funkcja zwraca dane zalogowanego użytkownika dla układu strony albo `undefined`. */
function userView(wr: WebRequest): { email: string; isAdmin: boolean; csrf: string } | undefined {
  return wr.session ? { email: wr.session.user.email, isAdmin: wr.session.user.isAdmin, csrf: wr.session.session.csrf } : undefined;
}

/** Funkcja buduje stronę logowania z formularzem i komunikatem. */
function loginPage(wr: WebRequest, next: string, flash?: Flash, email = "", status = 200): Response {
  const registration = wr.ctx.config.registration.mode !== "closed" ? html`<p class="muted">Nie masz konta? <a href="/register">Zarejestruj się</a>.</p>` : html``;
  return page({
    title: "Logowanie",
    flash,
    status,
    body: html`<form class="card narrow" method="post" action="/login">
      <h1>Logowanie</h1>${csrfField(anonymousCsrf(wr.ctx))}<input type="hidden" name="next" value="${next}">
      <label for="email">Adres e-mail</label><input id="email" name="email" type="email" value="${email}" autocomplete="username" required>
      <label for="password">Hasło</label><input id="password" name="password" type="password" autocomplete="current-password" required>
      <label for="totp">Kod z aplikacji uwierzytelniającej (jeżeli włączono)</label><input id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code">
      <p><button>Zaloguj</button></p>${registration}</form>`,
  });
}

/** Funkcja obsługuje wysłanie formularza logowania: limity prób, hasło, drugi składnik i utworzenie sesji. */
async function handleLogin(wr: WebRequest): Promise<Response> {
  const next = safeNext(wr.url.searchParams.get("next") ?? wr.form.get("next"));
  if (wr.request.method === "GET") {
    if (wr.session) return redirect(next);
    const flash: Flash | undefined = wr.url.searchParams.get("registered") ? { kind: "ok", text: "Konto zostało utworzone. Zaloguj się." } : undefined;
    return loginPage(wr, next, flash);
  }
  checkOrigin(wr);
  checkCsrf(wr);
  const wait = wr.ctx.anonymousLimiter.hit(`login:${wr.ip}`);
  if (wait > 0) return loginPage(wr, next, { kind: "error", text: `Zbyt wiele prób logowania. Spróbuj ponownie za ${wait} s.` }, "", 429);
  const email = wr.form.get("email") ?? "";
  try {
    const login = await wr.ctx.auth.login({ email, password: wr.form.get("password") ?? "", totp: wr.form.get("totp") ?? "" }, wr.ip, wr.request.headers.get("user-agent") ?? "");
    return redirect(next, { "set-cookie": sessionCookie(wr, login.cookie, wr.ctx.config.tokens.webSessionTtlSeconds) });
  } catch (error) {
    if (error instanceof GatewayError) return loginPage(wr, next, { kind: "error", text: error.message }, email, error.status);
    throw error;
  }
}

/** Funkcja obsługuje wylogowanie: niszczy sesję i przekierowuje na stronę logowania. */
async function handleLogout(wr: WebRequest): Promise<Response> {
  if (wr.request.method !== "POST") return redirect("/login");
  checkOrigin(wr);
  checkCsrf(wr);
  if (wr.cookie) await wr.ctx.stores.sessions.destroy(wr.cookie);
  return redirect("/login", { "set-cookie": sessionCookie(wr, "", 0) });
}

/** Funkcja buduje stronę rejestracji z formularzem i komunikatem. */
function registerPage(wr: WebRequest, flash?: Flash, status = 200): Response {
  const mode = wr.ctx.config.registration.mode;
  if (mode === "closed") return page({ title: "Rejestracja", status: 403, body: html`<section class="narrow"><h1>Rejestracja</h1><p>Rejestracja jest wyłączona. Skontaktuj się z administratorem Danaco.</p></section>` });
  const invite = wr.url.searchParams.get("invite") ?? wr.form.get("invite") ?? "";
  const inviteField =
    mode === "invite" || invite !== ""
      ? html`<label for="invite">Kod zaproszenia</label><input id="invite" name="invite" value="${invite}" ${mode === "invite" ? "required" : ""}>`
      : html``;
  return page({
    title: "Rejestracja",
    flash,
    status,
    body: html`<form class="card narrow" method="post" action="/register">
      <h1>Rejestracja</h1>${csrfField(anonymousCsrf(wr.ctx))}${inviteField}
      <label for="email">Adres e-mail</label><input id="email" name="email" type="email" value="${wr.form.get("email") ?? ""}" autocomplete="username" required>
      <label for="name">Nazwa wyświetlana</label><input id="name" name="name" value="${wr.form.get("name") ?? ""}" autocomplete="name">
      <label for="password">Hasło (co najmniej ${wr.ctx.config.registration.minPasswordLength} znaków)</label><input id="password" name="password" type="password" autocomplete="new-password" required>
      <label for="password2">Powtórz hasło</label><input id="password2" name="password2" type="password" autocomplete="new-password" required>
      <p><button>Utwórz konto</button></p><p class="muted"><a href="/login">Mam już konto</a></p></form>`,
  });
}

/** Funkcja obsługuje wysłanie formularza rejestracji zgodnie z trybem rejestracji. */
async function handleRegister(wr: WebRequest): Promise<Response> {
  if (wr.request.method === "GET") return registerPage(wr);
  checkOrigin(wr);
  checkCsrf(wr);
  const wait = wr.ctx.anonymousLimiter.hit(`register:${wr.ip}`);
  if (wait > 0) return registerPage(wr, { kind: "error", text: `Zbyt wiele prób. Spróbuj ponownie za ${wait} s.` }, 429);
  const password = wr.form.get("password") ?? "";
  if (password !== (wr.form.get("password2") ?? "")) return registerPage(wr, { kind: "error", text: "Hasła nie są takie same." }, 400);
  try {
    await wr.ctx.auth.register({ email: wr.form.get("email") ?? "", name: wr.form.get("name") ?? "", password, inviteCode: wr.form.get("invite") ?? "" }, wr.ip);
    return redirect("/login?registered=1");
  } catch (error) {
    if (error instanceof GatewayError) return registerPage(wr, { kind: "error", text: error.message }, error.status);
    throw error;
  }
}

/** Funkcja zwraca użytkownika zalogowanego w przeglądarce albo przekierowanie na stronę logowania z adresem powrotu. */
function requireSession(wr: WebRequest): Response | undefined {
  if (wr.session) return undefined;
  return redirect(`/login?next=${encodeURIComponent(wr.url.pathname + wr.url.search)}`);
}

/** Funkcja obsługuje stronę zatwierdzania kodu urządzenia. */
async function handleDevice(wr: WebRequest): Promise<Response> {
  const gate = requireSession(wr);
  if (gate || !wr.session) return gate as Response;
  const user = userView(wr);
  const csrf = wr.session.session.csrf;
  if (wr.request.method === "POST") {
    checkOrigin(wr);
    checkCsrf(wr);
    const code = wr.form.get("user_code") ?? "";
    const decision = wr.form.get("decision") ?? "lookup";
    if (decision === "lookup") return redirect(`/device?user_code=${encodeURIComponent(code)}`);
    try {
      await wr.ctx.auth.decideDevice(code, wr.session.user, decision === "approve", wr.ip);
    } catch (error) {
      if (error instanceof GatewayError) return page({ title: "Kod urządzenia", user, status: error.status, flash: { kind: "error", text: error.message }, body: html`<p><a href="/device">Wpisz inny kod</a></p>` });
      throw error;
    }
    const text = decision === "approve" ? "Urządzenie zostało zatwierdzone. Możesz wrócić do terminala." : "Prośba o logowanie została odrzucona.";
    return page({ title: "Kod urządzenia", user, flash: { kind: "ok", text }, body: html`<p><a href="/device">Wpisz kolejny kod</a></p>` });
  }
  const wait = wr.ctx.anonymousLimiter.hit(`device-lookup:${wr.ip}`);
  if (wait > 0) return page({ title: "Kod urządzenia", user, status: 429, flash: { kind: "error", text: `Zbyt wiele prób. Spróbuj ponownie za ${wait} s.` }, body: html`` });
  const input = wr.url.searchParams.get("user_code") ?? "";
  const device = input ? await wr.ctx.auth.describeUserCode(input) : undefined;
  if (device) {
    return page({
      title: "Zatwierdzenie urządzenia",
      user,
      body: html`<form class="card narrow" method="post" action="/device"><h1>Zatwierdzenie logowania</h1>
        <p>Program <strong>${device.clientName || "Danaco Code"}</strong> prosi o dostęp do konta <strong>${wr.session.user.email}</strong>.</p>
        <p>Kod urządzenia: <code>${device.userCode}</code></p><p class="muted">Zatwierdź tylko wtedy, gdy kod widzisz w terminalu, w którym sam rozpocząłeś logowanie.</p>
        ${csrfField(csrf)}<input type="hidden" name="user_code" value="${device.userCode}">
        <p class="row"><button name="decision" value="approve">Zatwierdź</button><button class="danger" name="decision" value="deny">Odrzuć</button></p></form>`,
    });
  }
  const flash: Flash | undefined = input ? { kind: "error", text: "Kod jest nieznany, wygasł albo został już użyty." } : undefined;
  return page({
    title: "Kod urządzenia",
    user,
    flash,
    status: input ? 404 : 200,
    body: html`<form class="card narrow" method="post" action="/device"><h1>Logowanie urządzenia</h1>
      <p>Wpisz kod wyświetlony w terminalu przez program Danaco Code.</p>${csrfField(csrf)}<input type="hidden" name="decision" value="lookup">
      <label for="user_code">Kod urządzenia</label><input id="user_code" name="user_code" autocomplete="off" placeholder="XXXX-XXXX" required>
      <p><button>Dalej</button></p></form>`,
  });
}

/** Funkcja buduje stronę bezpieczeństwa konta: zmiana hasła, drugi składnik i tokeny. */
async function securityPage(wr: WebRequest, flash?: Flash, status = 200, secret = ""): Promise<Response> {
  if (!wr.session) return redirect("/login?next=/security");
  const user = wr.session.user;
  const csrf = wr.session.session.csrf;
  let totp = html``;
  if (user.totpEnabled)
    totp = html`<p>Drugi składnik jest <strong>włączony</strong>.</p><form method="post" action="/security/totp/disable">${csrfField(csrf)}
      <label for="dp">Hasło</label><input id="dp" name="password" type="password" autocomplete="current-password" required><p><button class="danger">Wyłącz drugi składnik</button></p></form>`;
  else if (secret !== "")
    totp = html`<p>Dodaj w aplikacji uwierzytelniającej sekret: <code>${secret}</code></p><p class="muted">Adres otpauth: <code>${totpUri(secret, user.email, "Danaco")}</code></p>
      <form method="post" action="/security/totp/confirm">${csrfField(csrf)}<label for="tc">Kod z aplikacji</label><input id="tc" name="code" inputmode="numeric" required>
      <p><button>Potwierdź i włącz</button></p></form>`;
  else totp = html`<p>Drugi składnik jest wyłączony.</p><form method="post" action="/security/totp/begin">${csrfField(csrf)}<p><button>Skonfiguruj drugi składnik</button></p></form>`;
  return page({
    title: "Bezpieczeństwo konta",
    user: userView(wr),
    admin: user.isAdmin,
    flash,
    status,
    body: html`<h1>Bezpieczeństwo konta</h1><p class="muted">Konto: ${user.email}, plan: ${user.plan}. Logowanie urządzenia: <a href="/device">zatwierdź kod</a>.</p>
      <section><h2>Zmiana hasła</h2><form method="post" action="/security/password">${csrfField(csrf)}
        <label for="cp">Hasło bieżące</label><input id="cp" name="current" type="password" autocomplete="current-password" required>
        <label for="np">Nowe hasło</label><input id="np" name="next" type="password" autocomplete="new-password" required>
        <p><button>Zmień hasło</button></p></form></section>
      <section><h2>Drugi składnik (TOTP)</h2>${totp}</section>`,
  });
}

/** Funkcja obsługuje operacje strony bezpieczeństwa konta. */
async function handleSecurity(wr: WebRequest, path: string): Promise<Response> {
  const gate = requireSession(wr);
  if (gate || !wr.session) return gate as Response;
  if (wr.request.method === "GET") return securityPage(wr);
  checkOrigin(wr);
  checkCsrf(wr);
  const user = wr.session.user;
  try {
    if (path === "/security/password") {
      await wr.ctx.auth.changePassword(user, wr.form.get("current") ?? "", wr.form.get("next") ?? "", wr.ip);
      return redirect("/login", { "set-cookie": sessionCookie(wr, "", 0) });
    }
    if (path === "/security/totp/begin") return securityPage(wr, undefined, 200, await wr.ctx.auth.beginTotp(user));
    if (path === "/security/totp/confirm") {
      await wr.ctx.auth.confirmTotp(user, wr.form.get("code") ?? "", wr.ip);
      const refreshed = await wr.ctx.auth.sessionFor(wr.cookie ?? "");
      return securityPage({ ...wr, ...(refreshed ? { session: refreshed } : {}) }, { kind: "ok", text: "Drugi składnik został włączony." });
    }
    if (path === "/security/totp/disable") {
      await wr.ctx.auth.disableTotp(user, wr.form.get("password") ?? "", wr.ip);
      const refreshed = await wr.ctx.auth.sessionFor(wr.cookie ?? "");
      return securityPage({ ...wr, ...(refreshed ? { session: refreshed } : {}) }, { kind: "ok", text: "Drugi składnik został wyłączony." });
    }
  } catch (error) {
    if (error instanceof GatewayError) {
      const secret = path === "/security/totp/confirm" ? wr.ctx.auth.totpSecretOf(user) : "";
      return securityPage(wr, { kind: "error", text: error.message }, error.status, secret);
    }
    throw error;
  }
  return page({ title: "Nie znaleziono", status: 404, body: html`<p>Nie znaleziono strony.</p>` });
}

/** Funkcja tworzy program obsługi stron przeglądarkowych; zwraca `undefined` dla ścieżek, których strony nie obsługują. */
function createWebHandler(ctx: AppContext, originOf: OriginResolver): (request: Request, url: URL, ip: string) => Promise<Response | undefined> {
  return async (request, url, ip) => {
    const path = url.pathname;
    const known = path === "/" || ["/login", "/logout", "/register", "/device"].includes(path) || path.startsWith("/security") || path.startsWith("/admin");
    if (!known) return undefined;
    const cookie = parseCookies(request.headers.get("cookie"))[COOKIE];
    const session = cookie ? await ctx.auth.sessionFor(cookie) : undefined;
    let form = new URLSearchParams();
    if (request.method === "POST") {
      const bytes = await readLimited(request, ctx.config.server.jsonBodyMaxBytes);
      if (bytes === undefined) throw new GatewayError(413, "payload_too_large", "Treść żądania jest zbyt duża");
      form = new URLSearchParams(new TextDecoder().decode(bytes));
    }
    const wr: WebRequest = { ctx, request, url, ip, origin: originOf(ctx, request), form, ...(session ? { session } : {}), ...(cookie ? { cookie } : {}) };
    try {
      if (path === "/") return session ? redirect(session.user.isAdmin ? "/admin/users" : "/device") : redirect("/login");
      if (path === "/login") return await handleLogin(wr);
      if (path === "/logout") return await handleLogout(wr);
      if (path === "/register") return await handleRegister(wr);
      if (path === "/device") return await handleDevice(wr);
      if (path.startsWith("/security")) return await handleSecurity(wr, path);
      const gate = requireSession(wr);
      if (gate) return gate;
      if (!session?.user.isAdmin) return page({ title: "Brak dostępu", status: 403, user: userView(wr), body: html`<p>Panel jest dostępny wyłącznie dla administratora Danaco.</p>` });
      if (request.method === "POST") {
        checkOrigin(wr);
        checkCsrf(wr);
      }
      return await handleAdmin({ ctx, request, url, ip, form, user: session.user, csrf: session.session.csrf });
    } catch (error) {
      if (error instanceof GatewayError && request.headers.get("accept")?.includes("text/html") !== false)
        return page({ title: "Błąd", status: error.status, user: userView(wr), flash: { kind: "error", text: error.message }, body: html`<p><a href="/">Wróć do strony głównej</a></p>` });
      throw error;
    }
  };
}

export { anonymousCsrf, createWebHandler, safeNext };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
