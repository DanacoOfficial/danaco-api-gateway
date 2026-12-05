// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/web/admin.ts
// Responsibility:   Administrator panel pages.
// Dependencies:     ../admin.ts, ../context.ts, ../store.ts, ../util.ts, ./html.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł obsługuje panel administracyjny bramy dostępny wyłącznie dla administratora Danaco:
// użytkownicy, zaproszenia, tokeny, konta dostawców, plany i limity, zaplecza, klucze usług, zużycie
// oraz dziennik audytu. Moduł nie zawiera własnej logiki biznesowej i wywołuje operacje usługi
// administracyjnej, która zapisuje wpisy audytu.

import { AdminService } from "../admin.ts";
import type { Actor } from "../admin.ts";
import type { AppContext } from "../context.ts";
import type { UserRecord } from "../store.ts";
import { dayKey } from "../store.ts";
import { GatewayError, nowSeconds } from "../util.ts";
import { csrfField, html, page, when } from "./html.ts";
import type { Flash, Raw } from "./html.ts";

/** Interfejs opisuje żądanie panelu: kontekst, żądanie, dane formularza oraz zalogowanego administratora. */
interface AdminRequest {
  ctx: AppContext;
  request: Request;
  url: URL;
  ip: string;
  form: URLSearchParams;
  user: UserRecord;
  csrf: string;
}

/** Funkcja buduje stronę panelu administratora z tytułem, treścią i komunikatem. */
function view(ar: AdminRequest, title: string, body: Raw, flash?: Flash, status = 200): Response {
  return page({ title, body, flash, status, admin: true, user: { email: ar.user.email, isAdmin: true, csrf: ar.csrf } });
}

/** Funkcja czyta pole formularza jako liczbę; puste pole daje wartość `fallback`, a nie-liczba błąd 400. */
function numberField(form: URLSearchParams, name: string, fallback: number): number {
  const text = (form.get(name) ?? "").trim();
  if (text === "") return fallback;
  const value = Number(text);
  if (!Number.isFinite(value)) throw new GatewayError(400, "invalid_number", `Pole ${name} musi być liczbą`);
  return value;
}

/** Funkcja buduje mały formularz jednej akcji panelu z tokenem CSRF i ukrytymi polami. */
function actionForm(ar: AdminRequest, action: string, fields: Record<string, string>, label: string, danger = false): Raw {
  return html`<form class="inline" method="post" action="${action}">${csrfField(ar.csrf)}${Object.entries(fields).map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`)}
    <button class="${danger ? "danger" : "plain"}">${label}</button></form> `;
}

/** Funkcja buduje stronę listy użytkowników z formularzem tworzenia użytkownika. */
async function usersPage(ar: AdminRequest, admin: AdminService, flash?: Flash): Promise<Response> {
  const [users, plans] = await Promise.all([admin.listUsers(), admin.listPlans()]);
  const options = plans.map((plan) => html`<option value="${plan.name}">${plan.name}</option>`);
  const rows = users.map(
    (user) => html`<tr><td>${user.email}<br><span class="muted">${user.name}</span></td><td>${user.plan}</td><td>${user.isAdmin ? "tak" : "nie"}</td>
      <td>${user.disabled ? "wyłączone" : "aktywne"}${user.totpEnabled ? ", TOTP" : ""}</td><td>${when(user.lastLoginAt)}</td>
      <td>${actionForm(ar, "/admin/users/action", { user: user.id, action: user.disabled ? "enable" : "disable" }, user.disabled ? "Włącz" : "Wyłącz", !user.disabled)}
      ${actionForm(ar, "/admin/users/action", { user: user.id, action: user.isAdmin ? "revoke_admin" : "grant_admin" }, user.isAdmin ? "Odbierz administratora" : "Nadaj administratora")}
      ${actionForm(ar, "/admin/users/action", { user: user.id, action: "revoke_access" }, "Unieważnij tokeny i sesje", true)}
      ${user.totpEnabled ? actionForm(ar, "/admin/users/action", { user: user.id, action: "reset_totp" }, "Wyłącz TOTP", true) : ""}
      <form class="inline" method="post" action="/admin/users/action">${csrfField(ar.csrf)}<input type="hidden" name="user" value="${user.id}"><input type="hidden" name="action" value="set_plan">
        <select name="plan" style="min-width:6rem">${options}</select><button class="plain">Ustaw plan</button></form>
      <form class="inline" method="post" action="/admin/users/action">${csrfField(ar.csrf)}<input type="hidden" name="user" value="${user.id}"><input type="hidden" name="action" value="reset_password">
        <input name="password" type="password" placeholder="nowe hasło" style="min-width:8rem" autocomplete="new-password"><button class="plain">Ustaw hasło</button></form></td></tr>`,
  );
  return view(
    ar,
    "Użytkownicy",
    html`<h1>Użytkownicy</h1><section><table><tr><th>Konto</th><th>Plan</th><th>Administrator</th><th>Stan</th><th>Ostatnie logowanie</th><th>Operacje</th></tr>${rows}</table></section>
      <section><h2>Nowy użytkownik</h2><form method="post" action="/admin/users/create">${csrfField(ar.csrf)}<div class="row">
        <div><label>Adres e-mail</label><input name="email" type="email" required></div><div><label>Nazwa</label><input name="name"></div>
        <div><label>Hasło</label><input name="password" type="password" autocomplete="new-password" required></div>
        <div><label>Plan</label><select name="plan">${options}</select></div>
        <div><label>Administrator</label><select name="admin"><option value="">nie</option><option value="1">tak</option></select></div>
        <button>Utwórz</button></div></form></section>`,
    flash,
  );
}

/** Funkcja buduje stronę zaproszeń z formularzem tworzenia zaproszenia. */
async function invitationsPage(ar: AdminRequest, admin: AdminService, flash?: Flash, created?: { url: string; code: string }): Promise<Response> {
  const [invitations, plans] = await Promise.all([admin.listInvitations(), admin.listPlans()]);
  const now = nowSeconds();
  const rows = invitations.map((invitation) => {
    const state = invitation.revoked ? "unieważnione" : invitation.usedAt > 0 ? "użyte" : invitation.expiresAt <= now ? "wygasłe" : "oczekuje";
    return html`<tr><td><code>${invitation.id.slice(0, 8)}</code></td><td>${invitation.email || "dowolny"}</td><td>${invitation.plan}${invitation.isAdmin ? ", administrator" : ""}</td><td>${state}</td><td>${when(invitation.expiresAt)}</td>
      <td>${state === "oczekuje" ? actionForm(ar, "/admin/invitations/revoke", { id: invitation.id }, "Unieważnij", true) : ""}</td></tr>`;
  });
  const banner = created ? html`<section><h2>Utworzono zaproszenie</h2><p>Kod i adres są widoczne tylko teraz.</p><p>Kod: <code>${created.code}</code></p><p>Adres rejestracji: <code>${created.url}</code></p></section>` : html``;
  return view(
    ar,
    "Zaproszenia",
    html`<h1>Zaproszenia</h1>${banner}<section><table><tr><th>Identyfikator</th><th>Adres e-mail</th><th>Plan</th><th>Stan</th><th>Ważne do</th><th></th></tr>${rows}</table></section>
      <section><h2>Nowe zaproszenie</h2><form method="post" action="/admin/invitations/create">${csrfField(ar.csrf)}<div class="row">
        <div><label>Adres e-mail (opcjonalnie)</label><input name="email" type="email"></div>
        <div><label>Plan</label><select name="plan">${plans.map((plan) => html`<option value="${plan.name}">${plan.name}</option>`)}</select></div>
        <div><label>Administrator</label><select name="admin"><option value="">nie</option><option value="1">tak</option></select></div><button>Utwórz</button></div></form></section>`,
    flash,
  );
}

/** Funkcja buduje stronę tokenów użytkowników z możliwością unieważnienia. */
async function tokensPage(ar: AdminRequest, admin: AdminService, flash?: Flash): Promise<Response> {
  const tokens = await admin.listLongLivedTokens();
  const rows = tokens.map(
    (token) => html`<tr><td><code>${token.id}</code></td><td>${token.email}</td><td>${token.name}</td><td>…${token.hint}</td><td>${when(token.createdAt)}</td><td>${when(token.lastUsedAt)}</td><td>${token.expiresAt > 0 ? when(token.expiresAt) : "bez terminu"}</td>
      <td>${actionForm(ar, "/admin/tokens/revoke", { id: token.id }, "Unieważnij", true)}</td></tr>`,
  );
  return view(
    ar,
    "Tokeny",
    html`<h1>Tokeny długoterminowe</h1><p class="muted">Użytkownicy wydają je z silnika po zalogowaniu urządzenia. Administrator może unieważnić każdy token. Unieważnienie wszystkich tokenów użytkownika jest dostępne na stronie użytkowników.</p>
      <section><table><tr><th>Identyfikator</th><th>Użytkownik</th><th>Nazwa</th><th>Końcówka</th><th>Utworzony</th><th>Ostatnie użycie</th><th>Ważny do</th><th></th></tr>${rows}</table></section>`,
    flash,
  );
}

/** Funkcja buduje stronę kont dostawcy wraz z blokadami i zużyciem okien limitów. */
async function providersPage(ar: AdminRequest, admin: AdminService, flash?: Flash): Promise<Response> {
  const accounts = admin.listProviderAccounts();
  const exclusions = admin.providerExclusions();
  const rows = accounts.map((account) => {
    const own = exclusions.filter((entry) => entry.account === account.name);
    const blocks = own.length > 0 ? own.map((entry) => html`${entry.kind}${entry.model ? ` (${entry.model})` : ""}${entry.until ? ` do ${when(entry.until)}` : " bezterminowo"}<br>`) : html`brak`;
    const usage = account.usage["5h"] !== null || account.usage["7d"] !== null ? `5h: ${Math.round((account.usage["5h"] ?? 0) * 100)}%, 7d: ${Math.round((account.usage["7d"] ?? 0) * 100)}%` : "brak danych";
    return html`<tr><td>${account.name}<br><span class="muted">${account.label}</span></td><td>${account.kind}</td><td>${account.status}${account.loaded ? "" : " (nieodczytane)"}</td><td>${blocks}</td><td>${usage}</td><td>${account.inflight}</td>
      <td>${actionForm(ar, "/admin/providers/action", { name: account.name, action: "clear" }, "Zdejmij blokady")}${actionForm(ar, "/admin/providers/action", { name: account.name, action: account.status === "disabled" ? "enable" : "disable" }, account.status === "disabled" ? "Włącz" : "Wyłącz")}
      ${actionForm(ar, "/admin/providers/action", { name: account.name, action: "remove" }, "Usuń", true)}</td></tr>`;
  });
  return view(
    ar,
    "Konta dostawców",
    html`<h1>Konta dostawców modeli</h1><section><table><tr><th>Konto</th><th>Rodzaj</th><th>Stan</th><th>Blokady</th><th>Zużycie okien</th><th>W toku</th><th></th></tr>${rows}</table></section>
      <section><h2>Dodaj albo zastąp konto</h2><p class="muted">Poświadczenie jest szyfrowane kluczem głównym i nie jest później wyświetlane.</p>
      <form method="post" action="/admin/providers/add" autocomplete="off">${csrfField(ar.csrf)}<div class="row">
        <div><label>Nazwa</label><input name="name" required></div><div><label>Etykieta</label><input name="label"></div>
        <div><label>Rodzaj</label><select name="kind"><option value="apiKey">apiKey (klucz API)</option><option value="token">token (token dostępu)</option><option value="oauth">oauth (token dostępu i odnowienia)</option></select></div></div>
        <label>Klucz API (rodzaj apiKey)</label><input name="api_key" type="password" autocomplete="off">
        <label>Token dostępu (rodzaje token i oauth)</label><input name="access_token" type="password" autocomplete="off">
        <label>Token odnowienia (rodzaj oauth)</label><input name="refresh_token" type="password" autocomplete="off">
        <label>Ważność tokenu dostępu w sekundach (rodzaj oauth, opcjonalnie)</label><input name="expires_in" inputmode="numeric">
        <p><button>Zapisz konto</button></p></form></section>`,
    flash,
  );
}

/** Funkcja buduje stronę planów limitów z formularzem zapisu planu. */
async function plansPage(ar: AdminRequest, admin: AdminService, flash?: Flash): Promise<Response> {
  const plans = await admin.listPlans();
  const rows = plans.map(
    (plan) => html`<tr><td>${plan.name}</td><td>${plan.description}</td><td>${plan.requestsPerMinute}</td><td>${plan.concurrentRequests}</td><td>${plan.dailyTokenLimit || "bez limitu"}</td><td>${plan.monthlyTokenLimit || "bez limitu"}</td><td>${plan.allowedModels.join(", ") || "wszystkie"}</td></tr>`,
  );
  return view(
    ar,
    "Plany i limity",
    html`<h1>Plany i limity</h1><section><table><tr><th>Plan</th><th>Opis</th><th>Żądania na minutę</th><th>Żądania równoległe</th><th>Tokeny dziennie</th><th>Tokeny miesięcznie</th><th>Modele</th></tr>${rows}</table></section>
      <section><h2>Zapisz plan</h2><p class="muted">Zapis istniejącej nazwy zastępuje limity. Wartość 0 w limitach tokenów oznacza brak limitu.</p>
      <form method="post" action="/admin/plans/save">${csrfField(ar.csrf)}<div class="row">
        <div><label>Nazwa</label><input name="name" required></div><div><label>Opis</label><input name="description"></div>
        <div><label>Żądania na minutę</label><input name="rpm" value="${ar.ctx.config.registration.defaultPlanRequestsPerMinute}"></div><div><label>Żądania równoległe</label><input name="concurrent" value="${ar.ctx.config.registration.defaultPlanConcurrentRequests}"></div>
        <div><label>Tokeny dziennie</label><input name="daily" value="0"></div><div><label>Tokeny miesięcznie</label><input name="monthly" value="0"></div>
        <div><label>Dozwolone modele (po przecinku, puste: wszystkie)</label><input name="models"></div><button>Zapisz</button></div></form></section>`,
    flash,
  );
}

/** Funkcja buduje stronę kluczy usług zaplecz z formularzem tworzenia klucza. */
async function serviceKeysPage(ar: AdminRequest, admin: AdminService, flash?: Flash, created?: { name: string; key: string }): Promise<Response> {
  const keys = await admin.listServiceKeys();
  const banner = created ? html`<section><h2>Utworzono klucz usługi ${created.name}</h2><p>Klucz jest widoczny tylko teraz: <code>${created.key}</code></p></section>` : html``;
  const rows = keys.map((key) => html`<tr><td>${key.name}</td><td>${when(key.createdAt)}</td><td>${key.revoked ? "unieważniony" : "aktywny"}</td><td>${key.revoked ? "" : actionForm(ar, "/admin/service-keys/revoke", { name: key.name }, "Unieważnij", true)}</td></tr>`);
  return view(
    ar,
    "Klucze usług",
    html`<h1>Klucze usług</h1><p class="muted">Klucz usługi pozwala usłudze zaplecza wywołać punkt introspekcji tokenów.</p>${banner}<section><table><tr><th>Usługa</th><th>Utworzony</th><th>Stan</th><th></th></tr>${rows}</table></section>
      <section><h2>Nowy klucz usługi</h2><form method="post" action="/admin/service-keys/create">${csrfField(ar.csrf)}<div class="row"><div><label>Nazwa usługi</label><input name="name" required></div><button>Utwórz</button></div></form></section>`,
    flash,
  );
}

/** Funkcja buduje stronę zużycia tokenów w wybranym miesiącu. */
async function usagePage(ar: AdminRequest, admin: AdminService): Promise<Response> {
  const prefix = ar.url.searchParams.get("month") ?? dayKey(nowSeconds()).slice(0, 7);
  const [rows, users] = await Promise.all([admin.usage({ dayPrefix: prefix }), admin.listUsers()]);
  const emails = new Map(users.map((user) => [user.id, user.email]));
  const lines = rows.slice(0, ar.ctx.config.ui.usageTableRows).map(
    (row) => html`<tr><td>${row.day}</td><td>${emails.get(row.userId) ?? row.userId}</td><td>${row.account}</td><td>${row.model}</td><td>${row.requests}</td><td>${row.inputTokens}</td><td>${row.outputTokens}</td><td>${row.cacheReadInputTokens}</td><td>${row.cacheCreationInputTokens}</td></tr>`,
  );
  return view(
    ar,
    "Zużycie",
    html`<h1>Zużycie</h1><form method="get" action="/admin/usage" class="row"><div><label>Okres (RRRR-MM albo RRRR-MM-DD)</label><input name="month" value="${prefix}"></div><button>Pokaż</button></form>
      <section><table><tr><th>Dzień</th><th>Użytkownik</th><th>Konto dostawcy</th><th>Model</th><th>Żądania</th><th>Wejście</th><th>Wyjście</th><th>Odczyt cache</th><th>Zapis cache</th></tr>${lines}</table></section>`,
  );
}

/** Funkcja buduje stronę skonfigurowanych zaplecz. */
async function backendsPage(ar: AdminRequest, admin: AdminService): Promise<Response> {
  const rows = admin.backends().map((backend) => html`<tr><td>${backend.service}</td><td>${backend.configured ? "skonfigurowane" : "brak (odpowiedź 503)"}</td><td>${backend.url || "—"}</td><td>${backend.hasKey ? "tak" : "nie"}</td></tr>`);
  return view(
    ar,
    "Zaplecza",
    html`<h1>Usługi zaplecza</h1><p class="muted">Adresy zaplecza ustawia się wyłącznie w konfiguracji bramy (zmienne środowiska albo plik konfiguracji). Panel pokazuje ich stan bez kluczy.</p>
      <section><table><tr><th>Usługa</th><th>Stan</th><th>Adres</th><th>Klucz usługi</th></tr>${rows}</table></section>`,
  );
}

/** Funkcja buduje stronę dziennika audytu z filtrem po akcji. */
async function auditPage(ar: AdminRequest, admin: AdminService): Promise<Response> {
  const filter = ar.url.searchParams.get("action") ?? "";
  const entries = await admin.audit(ar.ctx.config.ui.auditPageSize, filter || undefined);
  const rows = entries.map((entry) => html`<tr><td>${when(entry.ts)}</td><td>${entry.actorType} ${entry.actorId.slice(0, 8)}</td><td>${entry.action}</td><td>${entry.target}</td><td>${entry.detail}</td><td>${entry.ip}</td></tr>`);
  return view(
    ar,
    "Audyt",
    html`<h1>Dziennik audytu</h1><form method="get" action="/admin/audit" class="row"><div><label>Przedrostek zdarzenia</label><input name="action" value="${filter}"></div><button>Filtruj</button></form>
      <section><table><tr><th>Czas</th><th>Autor</th><th>Zdarzenie</th><th>Cel</th><th>Szczegóły</th><th>Adres IP</th></tr>${rows}</table></section>`,
  );
}

/** Funkcja obsługuje wszystkie żądania panelu pod `/admin` i zwraca stronę albo przekierowanie. */
async function handleAdmin(ar: AdminRequest): Promise<Response> {
  const admin = new AdminService(ar.ctx);
  const actor: Actor = { type: "admin", id: ar.user.id, ip: ar.ip };
  const path = ar.url.pathname.replace(/\/+$/, "") || "/admin";
  const form = ar.form;
  /** Funkcja buduje komunikat o powodzeniu operacji. */
  const ok = (text: string): Flash => ({ kind: "ok", text });
  try {
    if (ar.request.method === "GET") {
      if (path === "/admin") return new Response(null, { status: 303, headers: { location: "/admin/users" } });
      if (path === "/admin/users") return await usersPage(ar, admin);
      if (path === "/admin/invitations") return await invitationsPage(ar, admin);
      if (path === "/admin/tokens") return await tokensPage(ar, admin);
      if (path === "/admin/providers") return await providersPage(ar, admin);
      if (path === "/admin/plans") return await plansPage(ar, admin);
      if (path === "/admin/backends") return await backendsPage(ar, admin);
      if (path === "/admin/service-keys") return await serviceKeysPage(ar, admin);
      if (path === "/admin/usage") return await usagePage(ar, admin);
      if (path === "/admin/audit") return await auditPage(ar, admin);
      return view(ar, "Nie znaleziono", html`<p>Nie znaleziono strony panelu.</p>`, undefined, 404);
    }
    if (ar.request.method !== "POST") return view(ar, "Metoda niedozwolona", html`<p>Metoda niedozwolona.</p>`, undefined, 405);
    if (path === "/admin/users/create") {
      const user = await admin.createUser(actor, { email: form.get("email") ?? "", name: form.get("name") ?? "", password: form.get("password") ?? "", plan: form.get("plan") ?? "", isAdmin: form.get("admin") === "1" });
      return await usersPage(ar, admin, ok(`Utworzono użytkownika ${user.email}.`));
    }
    if (path === "/admin/users/action") {
      const target = form.get("user") ?? "";
      const action = form.get("action") ?? "";
      if (action === "disable" || action === "enable") await admin.setDisabled(actor, target, action === "disable");
      else if (action === "grant_admin" || action === "revoke_admin") await admin.setAdmin(actor, target, action === "grant_admin");
      else if (action === "revoke_access") await admin.revokeAllAccess(actor, target);
      else if (action === "reset_totp") await admin.resetTotp(actor, target);
      else if (action === "set_plan") await admin.setPlan(actor, target, form.get("plan") ?? "");
      else if (action === "reset_password") await admin.resetPassword(actor, target, form.get("password") ?? "");
      else throw new GatewayError(400, "invalid_action", "Nieznana operacja");
      return await usersPage(ar, admin, ok("Operacja została wykonana."));
    }
    if (path === "/admin/invitations/create") {
      const created = await admin.createInvitation(actor, { email: form.get("email") ?? "", plan: form.get("plan") ?? "", isAdmin: form.get("admin") === "1" });
      return await invitationsPage(ar, admin, ok("Utworzono zaproszenie."), created);
    }
    if (path === "/admin/invitations/revoke") {
      await admin.revokeInvitation(actor, form.get("id") ?? "");
      return await invitationsPage(ar, admin, ok("Zaproszenie zostało unieważnione."));
    }
    if (path === "/admin/tokens/revoke") {
      await admin.revokeToken(actor, form.get("id") ?? "");
      return await tokensPage(ar, admin, ok("Token został unieważniony."));
    }
    if (path === "/admin/providers/add") {
      const kind = form.get("kind") ?? "";
      if (kind !== "apiKey" && kind !== "token" && kind !== "oauth") throw new GatewayError(400, "invalid_kind", "Nieznany rodzaj konta");
      const expiresIn = numberField(form, "expires_in", 0);
      await admin.addProviderAccount(actor, {
        name: (form.get("name") ?? "").trim(),
        kind,
        label: form.get("label") ?? "",
        credential: {
          ...(form.get("api_key") ? { apiKey: form.get("api_key") as string } : {}),
          ...(form.get("access_token") ? { accessToken: form.get("access_token") as string } : {}),
          ...(form.get("refresh_token") ? { refreshToken: form.get("refresh_token") as string } : {}),
          ...(kind === "oauth" ? { expiresAt: expiresIn > 0 ? nowSeconds() + expiresIn : 1 } : {}),
        },
      });
      return await providersPage(ar, admin, ok("Konto dostawcy zostało zapisane."));
    }
    if (path === "/admin/providers/action") {
      const name = form.get("name") ?? "";
      const action = form.get("action") ?? "";
      if (action === "clear") await admin.clearProviderExclusions(actor, name);
      else if (action === "disable" || action === "enable") await admin.setProviderDisabled(actor, name, action === "disable");
      else if (action === "remove") await admin.removeProviderAccount(actor, name);
      else throw new GatewayError(400, "invalid_action", "Nieznana operacja");
      return await providersPage(ar, admin, ok("Operacja została wykonana."));
    }
    if (path === "/admin/plans/save") {
      await admin.savePlan(actor, {
        name: (form.get("name") ?? "").trim(),
        description: form.get("description") ?? "",
        requestsPerMinute: numberField(form, "rpm", ar.ctx.config.registration.defaultPlanRequestsPerMinute),
        concurrentRequests: numberField(form, "concurrent", ar.ctx.config.registration.defaultPlanConcurrentRequests),
        dailyTokenLimit: numberField(form, "daily", 0),
        monthlyTokenLimit: numberField(form, "monthly", 0),
        allowedModels: (form.get("models") ?? "").split(",").map((item) => item.trim()).filter((item) => item !== ""),
      });
      return await plansPage(ar, admin, ok("Plan został zapisany."));
    }
    if (path === "/admin/service-keys/create") {
      const name = (form.get("name") ?? "").trim();
      return await serviceKeysPage(ar, admin, ok("Utworzono klucz usługi."), { name, key: await admin.createServiceKey(actor, name) });
    }
    if (path === "/admin/service-keys/revoke") {
      await admin.revokeServiceKey(actor, form.get("name") ?? "");
      return await serviceKeysPage(ar, admin, ok("Klucz usługi został unieważniony."));
    }
    return view(ar, "Nie znaleziono", html`<p>Nie znaleziono operacji panelu.</p>`, undefined, 404);
  } catch (error) {
    if (error instanceof GatewayError) return view(ar, "Błąd", html`<p><a href="/admin/users">Wróć do panelu</a></p>`, { kind: "error", text: error.message }, error.status);
    throw error;
  }
}

export { handleAdmin };
export type { AdminRequest };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
