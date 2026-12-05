// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/web.test.ts
// Responsibility:   Tests of browser pages and of the administrator panel.
// Dependencies:     ../src/crypto.ts, ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera testy integracyjne stron przeglądarkowych: rejestrację z zaproszenia, otwartą i
// wyłączoną, logowanie z blokadą po nieudanych próbach, drugi składnik TOTP, ochronę CSRF, zatwierdzanie
// kodu urządzenia w przeglądarce oraz panel administracyjny dostępny wyłącznie dla administratora.

import { afterEach, describe, expect, test } from "bun:test";
import { totpCode } from "../src/crypto.ts";
import { createHarness } from "./helpers.ts";
import type { Harness } from "./helpers.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

/** Interfejs opisuje odpowiedź strony: stan, nagłówki i treść. */
interface Page {
  status: number;
  text: string;
  location: string | null;
  cookie: string | null;
  headers: Headers;
}

/** Funkcja pobiera stronę metodą GET z opcjonalnym ciasteczkiem sesji. */
async function get(path: string, cookie?: string): Promise<Page> {
  const response = await h.call("GET", path, { headers: cookie ? { cookie: `dnc_session=${cookie}` } : {} });
  return pageOf(response);
}

/** Funkcja zamienia odpowiedź HTTP na opis strony. */
async function pageOf(response: Response): Promise<Page> {
  const setCookie = response.headers.get("set-cookie");
  const cookie = setCookie ? /dnc_session=([^;]*)/.exec(setCookie)?.[1] ?? null : null;
  return { status: response.status, text: await response.text(), location: response.headers.get("location"), cookie: cookie ? decodeURIComponent(cookie) : null, headers: response.headers };
}

/** Funkcja odczytuje token CSRF z formularza na stronie. */
function csrfOf(page: Page): string {
  const match = /name="csrf" value="([^"]+)"/.exec(page.text);
  if (!match?.[1]) throw new Error("Brak tokenu CSRF na stronie");
  return match[1];
}

/** Funkcja wysyła formularz metodą POST z polami i opcjonalnym ciasteczkiem sesji. */
async function post(path: string, fields: Record<string, string>, options: { cookie?: string; origin?: string; csrf?: string } = {}): Promise<Page> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (options.cookie) headers["cookie"] = `dnc_session=${options.cookie}`;
  if (options.origin) headers["origin"] = options.origin;
  const body = new URLSearchParams({ ...(options.csrf ? { csrf: options.csrf } : {}), ...fields }).toString();
  return pageOf(await h.call("POST", path, { headers, raw: body, ip: "198.51.100.20" }));
}

/** Funkcja loguje użytkownika w przeglądarce i zwraca wartość pliku cookie sesji oraz token CSRF sesji. */
async function browserLogin(email: string, password = "correct-horse-1", totp = ""): Promise<{ cookie: string; csrf: string }> {
  const form = await get("/login");
  const result = await post("/login", { email, password, totp }, { csrf: csrfOf(form), origin: "https://gateway.test" });
  expect(result.status).toBe(303);
  expect(result.cookie).toBeTruthy();
  const session = await h.ctx.auth.sessionFor(result.cookie as string);
  return { cookie: result.cookie as string, csrf: session!.session.csrf };
}

describe("rejestracja", () => {
  test("w trybie zaproszeń rejestracja bez zaproszenia jest odrzucana, a z zaproszeniem tworzy konto raz", async () => {
    h = await createHarness();
    const form = await get("/register");
    expect(form.status).toBe(200);
    expect(form.text).toContain("Kod zaproszenia");
    const fields = { email: "nowy@example.com", name: "Nowy", password: "bardzo-tajne-1", password2: "bardzo-tajne-1" };
    const rejected = await post("/register", { ...fields, invite: "" }, { csrf: csrfOf(form) });
    expect(rejected.status).toBe(403);
    expect(rejected.text).toContain("wymaga zaproszenia");

    const { AdminService } = await import("../src/admin.ts");
    const invitation = await new AdminService(h.ctx).createInvitation({ type: "admin", id: "test" }, { plan: "standard" });
    expect(invitation.url).toStartWith("https://gateway.test/register?invite=dnc_i_");
    const created = await post("/register", { ...fields, invite: invitation.code }, { csrf: csrfOf(form) });
    expect(created.status).toBe(303);
    expect(created.location).toBe("/login?registered=1");
    expect((await h.ctx.stores.users.byEmail("nowy@example.com"))?.plan).toBe("standard");
    const reused = await post("/register", { ...fields, email: "drugi@example.com", invite: invitation.code }, { csrf: csrfOf(form) });
    expect(reused.status).toBe(400);
    expect(reused.text).toContain("Zaproszenie");
    expect(await h.ctx.stores.users.byEmail("drugi@example.com")).toBeUndefined();
  });

  test("zaproszenie przypisane do adresu e-mail działa tylko dla tego adresu i nadaje plan oraz uprawnienia", async () => {
    h = await createHarness();
    await h.ctx.stores.plans.save({ name: "pro", description: "", requestsPerMinute: 500, concurrentRequests: 20, dailyTokenLimit: 0, monthlyTokenLimit: 0, allowedModels: [] });
    const { AdminService } = await import("../src/admin.ts");
    const invitation = await new AdminService(h.ctx).createInvitation({ type: "admin", id: "test" }, { email: "kasia@example.com", plan: "pro", isAdmin: true });
    const form = await get("/register");
    const base = { name: "K", password: "bardzo-tajne-1", password2: "bardzo-tajne-1", invite: invitation.code };
    expect((await post("/register", { ...base, email: "ktos@example.com" }, { csrf: csrfOf(form) })).status).toBe(400);
    expect((await post("/register", { ...base, email: "Kasia@Example.com" }, { csrf: csrfOf(form) })).status).toBe(303);
    const user = await h.ctx.stores.users.byEmail("kasia@example.com");
    expect(user).toMatchObject({ plan: "pro", isAdmin: true });
  });

  test("wygasłe i unieważnione zaproszenia są odrzucane", async () => {
    h = await createHarness();
    const { AdminService } = await import("../src/admin.ts");
    const admin = new AdminService(h.ctx);
    const expired = await admin.createInvitation({ type: "admin", id: "t" }, {});
    await h.ctx.db.run("UPDATE invitations SET expires_at = 1");
    const revoked = await admin.createInvitation({ type: "admin", id: "t" }, {});
    await admin.revokeInvitation({ type: "admin", id: "t" }, revoked.invitation.id);
    await expect(h.ctx.auth.register({ email: "a@example.com", name: "A", password: "bardzo-tajne-1", inviteCode: expired.code }, "1.1.1.1")).rejects.toMatchObject({ code: "invalid_invitation" });
    await expect(h.ctx.auth.register({ email: "a@example.com", name: "A", password: "bardzo-tajne-1", inviteCode: revoked.code }, "1.1.1.1")).rejects.toMatchObject({ code: "invalid_invitation" });
  });

  test("tryb otwarty pozwala na samodzielną rejestrację, a tryb zamknięty ją wyłącza", async () => {
    h = await createHarness({ DANACO_API_GATEWAY_REGISTRATION_MODE: "open" });
    const form = await get("/register");
    expect(form.text).not.toContain("Kod zaproszenia");
    const created = await post("/register", { email: "otwarty@example.com", name: "O", password: "bardzo-tajne-1", password2: "bardzo-tajne-1" }, { csrf: csrfOf(form) });
    expect(created.status).toBe(303);
    expect((await h.ctx.stores.users.byEmail("otwarty@example.com"))?.isAdmin).toBe(false);
    const weak = await post("/register", { email: "slaby@example.com", name: "S", password: "krotkie", password2: "krotkie" }, { csrf: csrfOf(form) });
    expect(weak.status).toBe(400);
    expect(weak.text).toContain("co najmniej 8 znaków");
    const mismatch = await post("/register", { email: "x@example.com", name: "S", password: "bardzo-tajne-1", password2: "inne-haslo-1" }, { csrf: csrfOf(form) });
    expect(mismatch.text).toContain("nie są takie same");
    await h.close();
    h = await createHarness({ DANACO_API_GATEWAY_REGISTRATION_MODE: "closed" });
    expect((await get("/register")).status).toBe(403);
    await expect(h.ctx.auth.register({ email: "z@example.com", name: "Z", password: "bardzo-tajne-1" }, "1.1.1.1")).rejects.toMatchObject({ code: "registration_closed" });
  });

  test("zduplikowany adres e-mail jest odrzucany", async () => {
    h = await createHarness({ DANACO_API_GATEWAY_REGISTRATION_MODE: "open" });
    await h.createUser("jest@example.com");
    await expect(h.ctx.auth.register({ email: "JEST@example.com", name: "J", password: "bardzo-tajne-1" }, "1.1.1.1")).rejects.toMatchObject({ code: "email_taken" });
  });
});

describe("logowanie w przeglądarce", () => {
  test("poprawne logowanie ustawia bezpieczny plik cookie, a wylogowanie niszczy sesję", async () => {
    h = await createHarness();
    await h.createUser("ala@example.com");
    const form = await get("/login");
    const result = await post("/login", { email: "ala@example.com", password: "correct-horse-1" }, { csrf: csrfOf(form), origin: "https://gateway.test" });
    expect(result.status).toBe(303);
    const setCookie = result.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Secure");
    const home = await get("/", result.cookie as string);
    expect(home.location).toBe("/device");
    const session = await h.ctx.auth.sessionFor(result.cookie as string);
    const out = await post("/logout", {}, { cookie: result.cookie as string, csrf: session!.session.csrf });
    expect(out.status).toBe(303);
    expect((await get("/device", result.cookie as string)).location).toStartWith("/login");
  });

  test("błędne hasło i nieznany użytkownik dają ten sam komunikat, a po serii błędów konto jest blokowane", async () => {
    h = await createHarness({ DANACO_API_GATEWAY_LOGIN_FAILURES_MAX: "3" });
    await h.createUser("ala@example.com");
    const results: Page[] = [];
    for (const email of ["ala@example.com", "nikt@example.com", "ala@example.com", "ala@example.com"]) {
      const form = await get("/login");
      results.push(await post("/login", { email, password: "zle-haslo-123" }, { csrf: csrfOf(form) }));
    }
    expect(results[0]?.status).toBe(401);
    expect(results[0]?.text).toContain("Adres e-mail lub hasło są niepoprawne");
    expect(results[1]?.text).toContain("Adres e-mail lub hasło są niepoprawne");
    const locked = await get("/login").then((form) => post("/login", { email: "ala@example.com", password: "correct-horse-1" }, { csrf: csrfOf(form) }));
    expect(locked.status).toBe(429);
    expect(locked.text).toContain("zablokowane");
    const audit = await h.ctx.stores.audit.recent(20, "login.failure");
    expect(audit.length).toBeGreaterThanOrEqual(3);
  });

  test("formularz bez tokenu CSRF albo z obcym nagłówkiem Origin jest odrzucany", async () => {
    h = await createHarness();
    await h.createUser("ala@example.com");
    const form = await get("/login");
    expect((await post("/login", { email: "ala@example.com", password: "correct-horse-1" })).status).toBe(403);
    expect((await post("/login", { email: "ala@example.com", password: "correct-horse-1" }, { csrf: "1.zly" })).status).toBe(403);
    expect((await post("/login", { email: "ala@example.com", password: "correct-horse-1" }, { csrf: csrfOf(form), origin: "https://zly.example" })).status).toBe(403);
    const { cookie } = await browserLogin("ala@example.com");
    expect((await post("/logout", {}, { cookie, csrf: "zly" })).status).toBe(403);
  });

  test("adres powrotu jest ograniczony do ścieżek w obrębie bramy", async () => {
    h = await createHarness();
    await h.createUser("ala@example.com");
    const form = await get("/login?next=https://zly.example/");
    const result = await post("/login", { email: "ala@example.com", password: "correct-horse-1", next: "//zly.example/x" }, { csrf: csrfOf(form) });
    expect(result.location).toBe("/");
    const ok = await post("/login", { email: "ala@example.com", password: "correct-horse-1", next: "/device?user_code=ABCD-EFGH" }, { csrf: csrfOf(form) });
    expect(ok.location).toBe("/device?user_code=ABCD-EFGH");
  });

  test("logowanie z drugim składnikiem wymaga kodu TOTP, a ten sam kod nie działa dwa razy", async () => {
    h = await createHarness();
    await h.createUser("ala@example.com");
    const { cookie, csrf } = await browserLogin("ala@example.com");
    const started = await post("/security/totp/begin", {}, { cookie, csrf });
    const secret = /Dodaj w aplikacji uwierzytelniającej sekret: <code>([A-Z2-7]+)<\/code>/.exec(started.text)?.[1];
    expect(secret).toBeTruthy();
    const step = Math.floor(Date.now() / 30000);
    expect((await post("/security/totp/confirm", { code: "000000" }, { cookie, csrf })).status).toBe(400);
    const confirmed = await post("/security/totp/confirm", { code: totpCode(secret as string, step) }, { cookie, csrf });
    expect(confirmed.text).toContain("Drugi składnik został włączony");
    expect((await h.ctx.stores.users.byEmail("ala@example.com"))?.totpEnabled).toBe(true);
    expect((await h.ctx.stores.users.byEmail("ala@example.com"))?.totpSecret).not.toContain(secret as string);

    const form = await get("/login");
    const missing = await post("/login", { email: "ala@example.com", password: "correct-horse-1" }, { csrf: csrfOf(form) });
    expect(missing.status).toBe(401);
    expect(missing.text).toContain("kod z aplikacji");
    const replay = await post("/login", { email: "ala@example.com", password: "correct-horse-1", totp: totpCode(secret as string, step) }, { csrf: csrfOf(form) });
    expect(replay.status).toBe(401);
    const next = await post("/login", { email: "ala@example.com", password: "correct-horse-1", totp: totpCode(secret as string, step + 1) }, { csrf: csrfOf(form) });
    expect(next.status).toBe(303);

    const disabled = await post("/security/totp/disable", { password: "correct-horse-1" }, { cookie, csrf });
    expect(disabled.text).toContain("wyłączony");
  });

  test("zmiana hasła kończy sesje i unieważnia tokeny", async () => {
    h = await createHarness();
    await h.createUser("ala@example.com");
    const tokens = await h.login("ala@example.com");
    const { cookie, csrf } = await browserLogin("ala@example.com");
    expect((await post("/security/password", { current: "zle", next: "nowe-haslo-123" }, { cookie, csrf })).status).toBe(401);
    const changed = await post("/security/password", { current: "correct-horse-1", next: "nowe-haslo-123" }, { cookie, csrf });
    expect(changed.status).toBe(303);
    expect(await h.ctx.auth.sessionFor(cookie)).toBeUndefined();
    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${tokens.access}` } })).status).toBe(401);
    const relog = await browserLogin("ala@example.com", "nowe-haslo-123");
    expect(relog.cookie).toBeTruthy();
  });
});

describe("zatwierdzanie urządzenia w przeglądarce", () => {
  test("niezalogowany użytkownik jest kierowany do logowania z adresem powrotu, a zalogowany zatwierdza kod", async () => {
    h = await createHarness();
    await h.createUser("ala@example.com");
    const device = await h.json("POST", "/v1/auth/device", { body: { client_name: "Danaco Code 1.0" } });
    const code = String(device.body["user_code"]);
    const anonymous = await get(`/device?user_code=${code}`);
    expect(anonymous.status).toBe(303);
    expect(anonymous.location).toBe(`/login?next=${encodeURIComponent(`/device?user_code=${code}`)}`);

    const { cookie, csrf } = await browserLogin("ala@example.com");
    const confirm = await get(`/device?user_code=${code}`, cookie);
    expect(confirm.status).toBe(200);
    expect(confirm.text).toContain("Danaco Code 1.0");
    expect(confirm.text).toContain("ala@example.com");
    expect((await h.json("POST", "/v1/auth/token", { body: { device_code: device.body["device_code"] } })).body["error"]).toBe("authorization_pending");

    expect((await post("/device", { user_code: code, decision: "approve" }, { cookie, csrf: "zly" })).status).toBe(403);
    const approved = await post("/device", { user_code: code, decision: "approve" }, { cookie, csrf });
    expect(approved.text).toContain("zostało zatwierdzone");
    const tokens = await h.json("POST", "/v1/auth/token", { body: { device_code: device.body["device_code"] } });
    expect(tokens.status).toBe(200);
    expect(tokens.body["access_token"]).toBeTruthy();
    const again = await post("/device", { user_code: code, decision: "approve" }, { cookie, csrf });
    expect(again.status).toBe(404);
  });

  test("odrzucenie w przeglądarce kończy logowanie urządzenia komunikatem access_denied, a błędny kod nie ujawnia informacji", async () => {
    h = await createHarness();
    await h.createUser("ala@example.com");
    const device = await h.json("POST", "/v1/auth/device", { body: {} });
    const { cookie, csrf } = await browserLogin("ala@example.com");
    await post("/device", { user_code: String(device.body["user_code"]).toLowerCase(), decision: "deny" }, { cookie, csrf });
    expect((await h.json("POST", "/v1/auth/token", { body: { device_code: device.body["device_code"] } })).body["error"]).toBe("access_denied");
    const missing = await get("/device?user_code=ZZZZ-ZZZZ", cookie);
    expect(missing.status).toBe(404);
    expect(missing.text).toContain("nieznany, wygasł albo został już użyty");
  });
});

describe("panel administracyjny", () => {
  test("zwykły użytkownik nie ma dostępu do panelu, a niezalogowany jest kierowany do logowania", async () => {
    h = await createHarness();
    await h.createUser("ala@example.com");
    expect((await get("/admin/users")).location).toStartWith("/login");
    const { cookie, csrf } = await browserLogin("ala@example.com");
    for (const path of ["/admin", "/admin/users", "/admin/providers", "/admin/audit"]) expect((await get(path, cookie)).status).toBe(403);
    const post403 = await post("/admin/users/create", { email: "x@example.com", password: "bardzo-tajne-1" }, { cookie, csrf });
    expect(post403.status).toBe(403);
    expect(await h.ctx.stores.users.byEmail("x@example.com")).toBeUndefined();
    const page = await get("/security", cookie);
    expect(page.text).not.toContain("/admin/users");
    expect(page.text).not.toContain("klucz");
  });

  test("administrator zarządza użytkownikami, zaproszeniami, planami, kontami dostawców i kluczami usług", async () => {
    h = await createHarness();
    await h.createUser("admin@example.com", { admin: true });
    const { cookie, csrf } = await browserLogin("admin@example.com");
    for (const path of ["/admin/users", "/admin/invitations", "/admin/tokens", "/admin/providers", "/admin/plans", "/admin/backends", "/admin/service-keys", "/admin/usage", "/admin/audit"]) {
      const page = await get(path, cookie);
      expect(page.status).toBe(200);
      expect(page.text).toContain("Brama Danaco");
    }
    expect((await get("/admin", cookie)).location).toBe("/admin/users");
    const options = { cookie, csrf };

    const created = await post("/admin/users/create", { email: "kasia@example.com", name: "Kasia", password: "bardzo-tajne-1", plan: "standard" }, options);
    expect(created.text).toContain("Utworzono użytkownika kasia@example.com");
    const kasia = await h.ctx.stores.users.byEmail("kasia@example.com");
    await post("/admin/plans/save", { name: "pro", description: "Plan rozszerzony", rpm: "300", concurrent: "16", daily: "0", monthly: "1000000", models: "claude-a, claude-b" }, options);
    expect(await h.ctx.stores.plans.get("pro")).toMatchObject({ requestsPerMinute: 300, concurrentRequests: 16, monthlyTokenLimit: 1000000, allowedModels: ["claude-a", "claude-b"] });
    await post("/admin/users/action", { user: kasia!.id, action: "set_plan", plan: "pro" }, options);
    expect((await h.ctx.stores.users.byId(kasia!.id))?.plan).toBe("pro");
    await post("/admin/users/action", { user: kasia!.id, action: "disable" }, options);
    expect((await h.ctx.stores.users.byId(kasia!.id))?.disabled).toBe(true);

    const invitation = await post("/admin/invitations/create", { email: "", plan: "pro" }, options);
    expect(invitation.text).toContain("dnc_i_");
    expect((await get("/admin/invitations", cookie)).text).not.toContain("dnc_i_");

    const provider = await post("/admin/providers/add", { name: "konto-1", kind: "apiKey", label: "główne", api_key: "sk-ant-sekretny-klucz-123", access_token: "", refresh_token: "", expires_in: "" }, options);
    expect(provider.text).toContain("Konto dostawcy zostało zapisane");
    expect(provider.text).not.toContain("sk-ant-sekretny-klucz-123");
    expect((await get("/admin/providers", cookie)).text).toContain("konto-1");
    expect(h.ctx.registry.usableNames()).toContain("konto-1");
    await post("/admin/providers/action", { name: "konto-1", action: "disable" }, options);
    expect(h.ctx.registry.usableNames()).not.toContain("konto-1");

    const key = await post("/admin/service-keys/create", { name: "mcp" }, options);
    expect(key.text).toContain("dnc_sk_");
    expect((await get("/admin/service-keys", cookie)).text).not.toContain("dnc_sk_");
    const backends = await get("/admin/backends", cookie);
    expect(backends.text).toContain("http://mcp.test");
    expect(backends.text).not.toContain("mcp-secret");

    const audit = await get("/admin/audit", cookie);
    for (const action of ["user.create", "plan.save", "user.plan", "invitation.create", "provider.add", "service_key.create"]) expect(audit.text).toContain(action);
    expect(audit.text).not.toContain("sk-ant-sekretny-klucz-123");
  });

  test("panel odrzuca formularze bez tokenu CSRF oraz wartości spoza dozwolonych zakresów", async () => {
    h = await createHarness();
    await h.createUser("admin@example.com", { admin: true });
    const { cookie, csrf } = await browserLogin("admin@example.com");
    expect((await post("/admin/users/create", { email: "x@example.com", password: "bardzo-tajne-1" }, { cookie })).status).toBe(403);
    expect((await post("/admin/plans/save", { name: "ZŁY NAZWA", rpm: "1", concurrent: "1" }, { cookie, csrf })).status).toBe(400);
    expect((await post("/admin/providers/add", { name: "a", kind: "inny", api_key: "x" }, { cookie, csrf })).status).toBe(400);
    expect((await post("/admin/users/action", { user: "nikt", action: "disable" }, { cookie, csrf })).status).toBe(404);
  });

  test("administrator unieważnia token długoterminowy użytkownika z panelu", async () => {
    h = await createHarness();
    await h.createUser("admin@example.com", { admin: true });
    await h.createUser("ala@example.com");
    const session = await h.login("ala@example.com");
    const issued = await h.json("POST", "/v1/auth/long-lived-tokens", { headers: { authorization: `Bearer ${session.access}` }, body: { name: "ci" } });
    const { cookie, csrf } = await browserLogin("admin@example.com");
    const listing = await get("/admin/tokens", cookie);
    expect(listing.text).toContain("ala@example.com");
    expect(listing.text).not.toContain(String(issued.body["token"]));
    await post("/admin/tokens/revoke", { id: String(issued.body["id"]) }, { cookie, csrf });
    expect((await h.json("GET", "/v1/auth/me", { headers: { authorization: `Bearer ${issued.body["token"]}` } })).status).toBe(401);
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
