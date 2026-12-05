// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/admin.ts
// Responsibility:   Administration service shared by the command line and the web panel: users, invitations, plans, provider accounts, keys, audit.
// Dependencies:     ./config.ts, ./context.ts, ./crypto.ts, ./models/registry.ts, ./store.ts, ./util.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera operacje administracyjne bramy wspólne dla poleceń wiersza poleceń i interfejsu
// administracyjnego w przeglądarce: użytkownicy, zaproszenia, plany i limity, konta dostawców, klucze
// usług oraz raporty zużycia i dziennik audytu. Każda operacja zmieniająca stan zapisuje wpis audytu.

import type { AppContext } from "./context.ts";
import { SERVICE_NAMES } from "./config.ts";
import type { ServiceName } from "./config.ts";
import { hashPassword } from "./crypto.ts";
import type { Credential } from "./models/registry.ts";
import type { AuditEntry, Invitation, Plan, TokenRecord, UsageRow, User } from "./store.ts";
import { dayKey } from "./store.ts";
import { GatewayError, nowSeconds } from "./util.ts";

/** Interfejs opisuje autora operacji zapisywanego w dzienniku audytu. */
interface Actor {
  type: "admin" | "system";
  id: string;
  ip?: string;
}

/** Interfejs opisuje stan zaplecza w widoku administracyjnym; klucz usługi nigdy nie jest ujawniany. */
interface BackendStatus {
  service: ServiceName;
  configured: boolean;
  url: string;
  hasKey: boolean;
}

/** Klasa zawiera operacje administracyjne bramy; interfejs wywołujący podaje autora operacji. */
class AdminService {
  readonly #ctx: AppContext;

  constructor(ctx: AppContext) {
    this.#ctx = ctx;
  }

  /** Metoda zapisuje zdarzenie audytu wykonane przez administratora albo system; błąd zapisu nie przerywa operacji. */
  async #audit(actor: Actor, action: string, target: string, detail = ""): Promise<void> {
    await this.#ctx.stores.audit.write({ actorType: actor.type, actorId: actor.id, action, target, detail, ip: actor.ip ?? "" });
  }

  /** Metoda tworzy użytkownika z podanym hasłem, planem i uprawnieniem administratora. */
  async createUser(actor: Actor, input: { email: string; name: string; password: string; plan?: string; isAdmin?: boolean }): Promise<User> {
    this.#ctx.auth.checkPassword(input.password, input.email);
    const plan = input.plan ?? this.#ctx.config.registration.defaultPlan;
    if (!(await this.#ctx.stores.plans.get(plan))) throw new GatewayError(404, "unknown_plan", `Plan ${plan} nie istnieje`);
    const user = await this.#ctx.stores.users.create({ email: input.email, name: input.name, passwordHash: await hashPassword(input.password, this.#ctx.config.security), plan, isAdmin: input.isAdmin === true });
    await this.#audit(actor, "user.create", user.email, `plan=${plan} admin=${user.isAdmin}`);
    return user;
  }

  /** Metoda zwraca wszystkich użytkowników w kolejności zapisu w bazie. */
  async listUsers(): Promise<User[]> {
    return this.#ctx.stores.users.list();
  }

  /** Metoda znajduje użytkownika po identyfikatorze albo adresie e-mail i zgłasza błąd 404, gdy użytkownik nie istnieje. */
  async #user(reference: string): Promise<NonNullable<Awaited<ReturnType<AppContext["stores"]["users"]["find"]>>>> {
    const user = await this.#ctx.stores.users.find(reference);
    if (!user) throw new GatewayError(404, "unknown_user", `Nie znaleziono użytkownika ${reference}`);
    return user;
  }

  /** Metoda przypisuje użytkownikowi plan. */
  async setPlan(actor: Actor, reference: string, plan: string): Promise<void> {
    const user = await this.#user(reference);
    if (!(await this.#ctx.stores.plans.get(plan))) throw new GatewayError(404, "unknown_plan", `Plan ${plan} nie istnieje`);
    await this.#ctx.stores.users.update(user.id, { plan });
    this.#ctx.auth.invalidateCache();
    await this.#audit(actor, "user.plan", user.email, plan);
  }

  /** Metoda wyłącza albo włącza konto użytkownika; wyłączenie kończy sesje i unieważnia tokeny. */
  async setDisabled(actor: Actor, reference: string, disabled: boolean): Promise<void> {
    const user = await this.#user(reference);
    await this.#ctx.stores.users.update(user.id, { disabled });
    if (disabled) {
      await this.#ctx.stores.sessions.destroyAllForUser(user.id);
      await this.#ctx.stores.tokens.revokeAllForUser(user.id, true);
    }
    this.#ctx.auth.invalidateCache();
    await this.#audit(actor, disabled ? "user.disable" : "user.enable", user.email);
  }

  /** Metoda nadaje albo odbiera użytkownikowi uprawnienia administratora i zapisuje zdarzenie audytu. */
  async setAdmin(actor: Actor, reference: string, isAdmin: boolean): Promise<void> {
    const user = await this.#user(reference);
    await this.#ctx.stores.users.update(user.id, { isAdmin });
    await this.#audit(actor, isAdmin ? "user.admin_grant" : "user.admin_revoke", user.email);
  }

  /** Metoda ustawia nowe hasło użytkownika, kończy jego sesje i unieważnia tokeny dostępu oraz odnowienia. */
  async resetPassword(actor: Actor, reference: string, password: string): Promise<void> {
    const user = await this.#user(reference);
    this.#ctx.auth.checkPassword(password, user.email);
    await this.#ctx.stores.users.update(user.id, { passwordHash: await hashPassword(password, this.#ctx.config.security) });
    await this.#ctx.stores.sessions.destroyAllForUser(user.id);
    await this.#ctx.stores.tokens.revokeAllForUser(user.id, false);
    this.#ctx.auth.invalidateCache();
    await this.#audit(actor, "user.password_reset", user.email);
  }

  /** Metoda wyłącza drugi składnik TOTP użytkownika, który utracił dostęp do aplikacji uwierzytelniającej. */
  async resetTotp(actor: Actor, reference: string): Promise<void> {
    const user = await this.#user(reference);
    await this.#ctx.stores.users.setTotp(user.id, "", false);
    await this.#ctx.stores.sessions.destroyAllForUser(user.id);
    await this.#audit(actor, "user.totp_reset", user.email);
  }

  /** Metoda unieważnia wszystkie sesje, tokeny i tokeny długoterminowe użytkownika. */
  async revokeAllAccess(actor: Actor, reference: string): Promise<void> {
    const user = await this.#user(reference);
    await this.#ctx.stores.sessions.destroyAllForUser(user.id);
    await this.#ctx.stores.tokens.revokeAllForUser(user.id, true);
    this.#ctx.auth.invalidateCache();
    await this.#audit(actor, "user.revoke_all", user.email);
  }

  /** Metoda zwraca aktywne tokeny długoterminowe wszystkich użytkowników albo jednego użytkownika, bez wartości tokenów. */
  async listLongLivedTokens(reference?: string): Promise<Array<TokenRecord & { email: string }>> {
    const user = reference ? await this.#user(reference) : undefined;
    const tokens = await this.#ctx.stores.tokens.listLong(user?.id);
    const emails = new Map((await this.#ctx.stores.users.list()).map((entry) => [entry.id, entry.email]));
    return tokens.map((token) => ({ ...token, email: emails.get(token.userId) ?? "" }));
  }

  /** Metoda unieważnia dowolny token (sesji, odnowienia albo długoterminowy) po identyfikatorze. */
  async revokeToken(actor: Actor, tokenId: string): Promise<void> {
    const record = await this.#ctx.stores.tokens.revokeById(tokenId);
    if (!record) throw new GatewayError(404, "unknown_token", "Nie znaleziono aktywnego tokenu o podanym identyfikatorze");
    this.#ctx.auth.invalidateCache();
    await this.#audit(actor, "token.revoke", tokenId, `kind=${record.kind} user=${record.userId}`);
  }

  /** Metoda tworzy zaproszenie i zwraca jego jawny kod oraz adres strony rejestracji, jeżeli adres publiczny jest znany. */
  async createInvitation(actor: Actor, input: { email?: string; plan?: string; isAdmin?: boolean; ttlSeconds?: number }): Promise<{ code: string; invitation: Invitation; url: string }> {
    const plan = input.plan ?? this.#ctx.config.registration.defaultPlan;
    if (!(await this.#ctx.stores.plans.get(plan))) throw new GatewayError(404, "unknown_plan", `Plan ${plan} nie istnieje`);
    const created = await this.#ctx.stores.invitations.create({
      ...(input.email ? { email: input.email } : {}),
      plan,
      isAdmin: input.isAdmin === true,
      createdBy: actor.id,
      ttlSeconds: input.ttlSeconds ?? this.#ctx.config.registration.inviteTtlSeconds,
    });
    await this.#audit(actor, "invitation.create", created.invitation.id, `plan=${plan} email=${input.email ?? ""}`);
    const base = this.#ctx.config.server.publicUrl;
    return { ...created, url: base ? `${base}/register?invite=${created.code}` : `/register?invite=${created.code}` };
  }

  /** Metoda zwraca wszystkie zaproszenia wraz ze stanem. */
  async listInvitations(): Promise<Invitation[]> {
    return this.#ctx.stores.invitations.list();
  }

  /** Metoda unieważnia zaproszenie i zapisuje zdarzenie audytu; nieistniejące zaproszenie daje błąd 404. */
  async revokeInvitation(actor: Actor, id: string): Promise<void> {
    if (!(await this.#ctx.stores.invitations.revoke(id))) throw new GatewayError(404, "unknown_invitation", "Nie znaleziono niewykorzystanego zaproszenia o tym identyfikatorze");
    await this.#audit(actor, "invitation.revoke", id);
  }

  /** Metoda zapisuje plan wraz z limitami żądań i zużycia; wartość zero oznacza brak limitu zużycia. */
  async savePlan(actor: Actor, plan: Plan): Promise<void> {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(plan.name)) throw new GatewayError(400, "invalid_plan_name", "Nazwa planu może zawierać małe litery, cyfry, myślniki i podkreślenia");
    if (plan.requestsPerMinute < 0 || plan.concurrentRequests < 1 || plan.dailyTokenLimit < 0 || plan.monthlyTokenLimit < 0) throw new GatewayError(400, "invalid_plan", "Limity planu są niepoprawne");
    await this.#ctx.stores.plans.save(plan);
    this.#ctx.auth.invalidateCache();
    await this.#audit(actor, "plan.save", plan.name, `rpm=${plan.requestsPerMinute} conc=${plan.concurrentRequests} day=${plan.dailyTokenLimit} month=${plan.monthlyTokenLimit} models=${plan.allowedModels.join(",")}`);
  }

  /** Metoda zwraca wszystkie plany limitów. */
  async listPlans(): Promise<Plan[]> {
    return this.#ctx.stores.plans.list();
  }

  /** Metoda dodaje albo zastępuje konto dostawcy; poświadczenie jest szyfrowane kluczem głównym przed zapisem. */
  async addProviderAccount(actor: Actor, input: { name: string; kind: "apiKey" | "token" | "oauth"; label?: string; credential: Credential }): Promise<void> {
    await this.#ctx.registry.add({ name: input.name, kind: input.kind, label: input.label ?? "", credential: input.credential });
    await this.#audit(actor, "provider.add", input.name, `kind=${input.kind}`);
  }

  /** Metoda zwraca konta dostawcy z ich stanem w puli i zużyciem okien limitów. */
  listProviderAccounts() {
    return this.#ctx.registry.view((name) => this.#ctx.providerLimits.usageWindow(name));
  }

  /** Metoda usuwa konto dostawcy z bazy i z puli oraz zapisuje zdarzenie audytu. */
  async removeProviderAccount(actor: Actor, name: string): Promise<void> {
    await this.#ctx.registry.remove(name);
    this.#ctx.providerLimits.forget(name);
    await this.#audit(actor, "provider.remove", name);
  }

  /** Metoda wyłącza albo włącza konto dostawcy i zapisuje zdarzenie audytu. */
  async setProviderDisabled(actor: Actor, name: string, disabled: boolean): Promise<void> {
    await this.#ctx.registry.setDisabled(name, disabled);
    await this.#audit(actor, disabled ? "provider.disable" : "provider.enable", name);
  }

  /** Metoda zdejmuje blokady konta dostawcy po wymianie poświadczenia albo po ręcznej weryfikacji. */
  async clearProviderExclusions(actor: Actor, name: string): Promise<void> {
    await this.#ctx.registry.clearExclusions(name);
    this.#ctx.providerLimits.forget(name);
    await this.#audit(actor, "provider.clear", name);
  }

  /** Metoda zwraca bieżące blokady kont dostawcy z migawki puli. */
  providerExclusions() {
    return this.#ctx.pool.snapshot().exclusions;
  }

  /** Metoda tworzy klucz usługi używany przez usługę zaplecza w introspekcji; jawny klucz jest widoczny tylko w wyniku. */
  async createServiceKey(actor: Actor, name: string): Promise<string> {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) throw new GatewayError(400, "invalid_service_name", "Nazwa usługi może zawierać małe litery, cyfry, myślniki i podkreślenia");
    const created = await this.#ctx.stores.serviceKeys.create(name);
    await this.#audit(actor, "service_key.create", name);
    return created.key;
  }

  /** Metoda unieważnia klucz usługi o podanej nazwie i zapisuje zdarzenie audytu. */
  async revokeServiceKey(actor: Actor, name: string): Promise<void> {
    if (!(await this.#ctx.stores.serviceKeys.revoke(name))) throw new GatewayError(404, "unknown_service_key", `Nie znaleziono aktywnego klucza usługi ${name}`);
    await this.#audit(actor, "service_key.revoke", name);
  }

  /** Metoda zwraca klucze usług bez wartości sekretów. */
  async listServiceKeys() {
    return this.#ctx.stores.serviceKeys.list();
  }

  /** Metoda zwraca stan wszystkich usług zaplecza z konfiguracji; adres jest pokazywany bez danych uwierzytelniających. */
  backends(): BackendStatus[] {
    return SERVICE_NAMES.map((service) => {
      const backend = this.#ctx.config.backends[service];
      let url = "";
      if (backend) {
        const parsed = new URL(backend.url);
        parsed.username = "";
        parsed.password = "";
        url = parsed.toString().replace(/\/$/, "");
      }
      return { service, configured: backend !== undefined, url, hasKey: Boolean(backend?.key) };
    });
  }

  /** Metoda zwraca wiersze zużycia dla wskazanego okresu (przedrostek klucza dnia) oraz opcjonalnie użytkownika. */
  async usage(filter: { userRef?: string; dayPrefix?: string }): Promise<UsageRow[]> {
    const user = filter.userRef ? await this.#user(filter.userRef) : undefined;
    return this.#ctx.stores.usage.rows({ ...(user ? { userId: user.id } : {}), dayPrefix: filter.dayPrefix ?? dayKey(nowSeconds()).slice(0, 7) });
  }

  /** Metoda zwraca ostatnie wpisy audytu, opcjonalnie z filtrem po przedrostku akcji. */
  async audit(limit: number, action?: string): Promise<AuditEntry[]> {
    return this.#ctx.stores.audit.recent(limit, action);
  }
}

export { AdminService };
export type { Actor, BackendStatus };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
