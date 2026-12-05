// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/auth.ts
// Responsibility:   Accounts and tokens: device login, access, refresh and long-lived tokens, introspection, service keys and TOTP.
// Dependencies:     ./config.ts, ./crypto.ts, ./log.ts, ./store.ts, ./util.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł realizuje uwierzytelnianie w bramie: logowanie urządzenia, wydawanie i odnawianie
// krótkotrwałych tokenów, klucze dostępu użytkowników, introspekcję dla usług zaplecza, logowanie
// przeglądarkowe z hasłem i drugim składnikiem TOTP oraz rejestrację z zaproszenia lub otwartą.

import type { GatewayConfig } from "./config.ts";
import { SecretBox, generateTotpSecret, hashPassword, verifyPassword, verifyTotp } from "./crypto.ts";
import type { Logger } from "./log.ts";
import { DEFAULT_SCOPES, normalizeEmail, publicUser } from "./store.ts";
import type { DeviceCode, Plan, Stores, TokenRecord, User, UserRecord, WebSession } from "./store.ts";
import { GatewayError, newId, nowSeconds, randomToken, safeEqual, sha256Hex } from "./util.ts";

/** Interfejs opisuje uwierzytelnionego wywołującego: użytkownika oraz token, którym się posłużył. */
interface Principal {
  user: User;
  tokenId: string;
  kind: "access" | "long";
  scopes: string[];
  expiresAt: number;
}

/** Interfejs opisuje odpowiedź z parą tokenów zwracaną przez punkty `token` i `refresh`. */
interface TokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: "Bearer";
  expires_in: number;
  user: { id: string; email: string; name: string; plan: string };
}

/** Interfejs opisuje odpowiedź punktu `device`. */
interface DeviceResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  interval: number;
  expires_in: number;
}

/** Interfejs opisuje wynik introspekcji tokenu. */
interface Introspection {
  active: boolean;
  user_id?: string;
  scopes?: string[];
  expires_at?: string | null;
}

/** Typ opisuje wynik odpytywania o kod urządzenia: tokeny albo kod błędu zgodny z umową. */
type PollResult = { ok: true; tokens: TokenResponse } | { ok: false; error: "authorization_pending" | "slow_down" | "expired_token" | "access_denied" };

/** Interfejs opisuje wpis pamięci podręcznej tokenów: uwierzytelnionego wywołującego i czas ważności wpisu. */
interface CacheEntry {
  principal: Principal;
  until: number;
}

const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
/** Stała zawiera hasło, z którego powstaje skrót wzorcowy wyrównujący czas odpowiedzi przy nieznanym użytkowniku. */
const DUMMY_PASSWORD = "danaco-api-gateway-dummy-password";

/** Funkcja normalizuje kod użytkownika wpisany w przeglądarce do postaci `XXXX-XXXX`. */
function normalizeUserCode(input: string): string {
  const cleaned = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return cleaned.length === 8 ? `${cleaned.slice(0, 4)}-${cleaned.slice(4)}` : cleaned;
}

/** Funkcja generuje losowy kod użytkownika w postaci `XXXX-XXXX` z alfabetu bez znaków łatwych do pomylenia. */
function generateUserCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const chars = Array.from(bytes, (byte) => USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length]).join("");
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/** Klasa zawiera całą logikę kont i tokenów bramy; warstwa HTTP wywołuje wyłącznie jej metody. */
class AuthService {
  readonly #stores: Stores;
  readonly #config: GatewayConfig;
  readonly #box: SecretBox;
  readonly #log: Logger;
  readonly #cache = new Map<string, CacheEntry>();
  readonly #dummyHash: Promise<string>;

  /** Konstruktor zapamiętuje magazyny, konfigurację, szyfr sekretów i dziennik oraz przygotowuje skrót wzorcowy hasła. */
  constructor(stores: Stores, config: GatewayConfig, box: SecretBox, log: Logger) {
    this.#dummyHash = hashPassword(DUMMY_PASSWORD, config.security);
    this.#stores = stores;
    this.#config = config;
    this.#box = box;
    this.#log = log;
  }

  /** Metoda zwraca plan użytkownika; gdy plan został usunięty, zwraca plan domyślny konfiguracji. */
  async planOf(user: User): Promise<Plan> {
    return (
      (await this.#stores.plans.get(user.plan)) ??
      (await this.#stores.plans.get(this.#config.registration.defaultPlan)) ?? {
        name: user.plan,
        description: "",
        requestsPerMinute: this.#config.registration.defaultPlanRequestsPerMinute,
        concurrentRequests: this.#config.registration.defaultPlanConcurrentRequests,
        dailyTokenLimit: 0,
        monthlyTokenLimit: 0,
        allowedModels: [],
      }
    );
  }

  /** Metoda usuwa z pamięci podręcznej wpisy, których czas ważności minął, i zwraca liczbę usuniętych wpisów. */
  sweepCache(): number {
    const now = nowSeconds();
    let removed = 0;
    for (const [key, entry] of this.#cache) {
      if (entry.until > now && (entry.principal.expiresAt === 0 || entry.principal.expiresAt > now)) continue;
      this.#cache.delete(key);
      removed += 1;
    }
    return removed;
  }

  /** Metoda zwraca liczbę wpisów pamięci podręcznej tokenów; służy diagnostyce i testom. */
  cacheSize(): number {
    return this.#cache.size;
  }

  /** Metoda czyści pamięć podręczną tokenów, aby unieważnienia działały natychmiast na tej instancji. */
  invalidateCache(): void {
    this.#cache.clear();
  }

  /** Metoda sprawdza token Bearer (token dostępu albo klucz dostępu) i zwraca wywołującego albo `undefined`. */
  async authenticate(token: string): Promise<Principal | undefined> {
    const key = sha256Hex(token);
    const now = nowSeconds();
    const cached = this.#cache.get(key);
    if (cached && cached.until > now && (cached.principal.expiresAt === 0 || cached.principal.expiresAt > now)) return cached.principal;
    this.#cache.delete(key);
    if (!/^dnc_(at|lt)_/.test(token)) return undefined;
    const record = await this.#stores.tokens.find(token);
    if (!record || (record.kind !== "access" && record.kind !== "long")) return undefined;
    if (record.revokedAt > 0 || (record.expiresAt > 0 && record.expiresAt <= now)) return undefined;
    const user = await this.#stores.users.byId(record.userId);
    if (!user || user.disabled) return undefined;
    const principal: Principal = { user: publicUser(user), tokenId: record.id, kind: record.kind, scopes: record.scopes, expiresAt: record.expiresAt };
    await this.#stores.tokens.touch(record, this.#config.tokens.touchIntervalSeconds);
    if (this.#config.tokens.cacheSeconds > 0) {
      if (this.#cache.size >= this.#config.tokens.cacheMaxEntries) this.#cache.clear();
      this.#cache.set(key, { principal, until: now + this.#config.tokens.cacheSeconds });
    }
    return principal;
  }

  /** Metoda wymusza obecność zakresu u wywołującego i zgłasza błąd 403, gdy zakresu brakuje. */
  requireScope(principal: Principal, scope: string): void {
    if (!principal.scopes.includes(scope) && !principal.scopes.includes("*"))
      throw new GatewayError(403, "insufficient_scope", `Token nie ma wymaganego zakresu: ${scope}`);
  }

  /** Metoda zwraca odpowiedź introspekcji dla tokenu; token nieważny daje wynik `active: false`. */
  async introspect(token: string): Promise<Introspection> {
    const principal = await this.authenticate(token);
    if (!principal) return { active: false };
    return { active: true, user_id: principal.user.id, scopes: principal.scopes, expires_at: principal.expiresAt > 0 ? new Date(principal.expiresAt * 1000).toISOString() : null };
  }

  /** Metoda sprawdza klucz usługi i zwraca nazwę usługi albo zgłasza błąd 401. */
  async requireServiceKey(key: string | undefined): Promise<string> {
    const name = key ? await this.#stores.serviceKeys.verify(key) : undefined;
    if (!name) throw new GatewayError(401, "invalid_service_key", "Wymagany jest ważny klucz usługi", {}, { "www-authenticate": 'Bearer realm="danaco-api-gateway"' });
    return name;
  }

  /** Metoda wystawia nową parę tokenów dostępu i odnowienia dla użytkownika w rodzinie tokenów i zapisuje je w bazie. */
  async #issuePair(user: User, familyId: string, scopes: readonly string[]): Promise<TokenResponse> {
    const access = await this.#stores.tokens.issue({ kind: "access", userId: user.id, scopes, familyId, ttlSeconds: this.#config.tokens.accessTtlSeconds });
    const refresh = await this.#stores.tokens.issue({ kind: "refresh", userId: user.id, scopes, familyId, ttlSeconds: this.#config.tokens.refreshTtlSeconds });
    return {
      access_token: access.token,
      refresh_token: refresh.token,
      token_type: "Bearer",
      expires_in: this.#config.tokens.accessTtlSeconds,
      user: { id: user.id, email: user.email, name: user.name, plan: user.plan },
    };
  }

  /** Metoda rozpoczyna logowanie urządzenia i zwraca kody oraz adres strony zatwierdzenia. */
  async startDevice(origin: string, clientName: string): Promise<DeviceResponse> {
    const base = this.#config.server.publicUrl || origin;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const deviceCode = randomToken("dnc_dc_", 32);
      const userCode = generateUserCode();
      try {
        await this.#stores.devices.create({
          deviceCode,
          userCode,
          ttlSeconds: this.#config.tokens.deviceCodeTtlSeconds,
          intervalSeconds: this.#config.tokens.deviceIntervalSeconds,
          clientName: clientName.slice(0, 80),
        });
      } catch {
        continue;
      }
      return {
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: `${base}/device`,
        verification_uri_complete: `${base}/device?user_code=${userCode}`,
        interval: this.#config.tokens.deviceIntervalSeconds,
        expires_in: this.#config.tokens.deviceCodeTtlSeconds,
      };
    }
    throw new GatewayError(503, "device_code_unavailable", "Nie udało się wygenerować kodu urządzenia");
  }

  /** Metoda zwraca opis kodu urządzenia dla strony zatwierdzenia albo `undefined`, gdy kod jest nieznany lub wygasł. */
  async describeUserCode(input: string): Promise<DeviceCode | undefined> {
    const device = await this.#stores.devices.byUserCode(normalizeUserCode(input));
    return device && device.status === "pending" && device.expiresAt > nowSeconds() ? device : undefined;
  }

  /** Metoda zatwierdza albo odrzuca kod urządzenia w imieniu zalogowanego użytkownika. */
  async decideDevice(input: string, user: User, approve: boolean, ip: string): Promise<void> {
    const device = await this.describeUserCode(input);
    if (!device) throw new GatewayError(404, "unknown_user_code", "Kod jest nieznany, wygasł albo został już użyty");
    const done = await this.#stores.devices.decide(device.id, approve ? "approved" : "denied", user.id);
    if (!done) throw new GatewayError(409, "user_code_used", "Kod został już rozstrzygnięty");
    await this.#stores.audit.write({ actorType: "user", actorId: user.id, action: approve ? "device.approve" : "device.deny", target: device.userCode, detail: device.clientName, ip });
  }

  /** Metoda obsługuje odpytywanie o tokeny: zwraca tokeny po zatwierdzeniu albo kod stanu zgodny z umową. */
  async pollDevice(deviceCode: string): Promise<PollResult> {
    const device = await this.#stores.devices.byDeviceCode(deviceCode);
    const now = nowSeconds();
    if (!device || device.status === "consumed" || device.expiresAt <= now) return { ok: false, error: "expired_token" };
    if (device.status === "denied") return { ok: false, error: "access_denied" };
    if (device.status === "pending") {
      const tooFast = device.lastPollAt > 0 && now - device.lastPollAt < device.intervalSeconds;
      const interval = tooFast ? device.intervalSeconds + 5 : device.intervalSeconds;
      await this.#stores.devices.setPolled(device.id, interval);
      return { ok: false, error: tooFast ? "slow_down" : "authorization_pending" };
    }
    const user = await this.#stores.users.byId(device.userId);
    if (!user || user.disabled) return { ok: false, error: "access_denied" };
    if (!(await this.#stores.devices.consume(device.id))) return { ok: false, error: "expired_token" };
    const tokens = await this.#issuePair(publicUser(user), newId(), DEFAULT_SCOPES);
    await this.#stores.audit.write({ actorType: "user", actorId: user.id, action: "token.issue", target: device.userCode, detail: device.clientName });
    return { ok: true, tokens };
  }

  /** Metoda odnawia parę tokenów; token odnowienia jest jednorazowy, a jego ponowne użycie unieważnia całą rodzinę. */
  async refresh(refreshToken: string): Promise<TokenResponse> {
    const invalid = new GatewayError(401, "invalid_grant", "Token odnowienia jest nieważny");
    const record: TokenRecord | undefined = /^dnc_rt_/.test(refreshToken) ? await this.#stores.tokens.find(refreshToken) : undefined;
    if (!record || record.kind !== "refresh" || record.revokedAt > 0 || record.expiresAt <= nowSeconds()) throw invalid;
    if (record.usedAt > 0 || !(await this.#stores.tokens.markUsed(record.id))) {
      await this.#stores.tokens.revokeFamily(record.familyId);
      this.invalidateCache();
      await this.#stores.audit.write({ actorType: "system", actorId: record.userId, action: "token.reuse_detected", target: record.familyId });
      this.#log.warn("refresh_token_reuse", { user_id: record.userId });
      throw invalid;
    }
    const user = await this.#stores.users.byId(record.userId);
    if (!user || user.disabled) throw invalid;
    return this.#issuePair(publicUser(user), record.familyId, record.scopes);
  }

  /** Metoda kończy logowanie: unieważnia rodzinę tokenów wskazanego tokenu dostępu albo odnowienia. */
  async logout(token: string, ip: string): Promise<void> {
    const record = await this.#stores.tokens.find(token);
    if (!record || record.kind === "long") return;
    await this.#stores.tokens.revokeFamily(record.familyId);
    this.invalidateCache();
    await this.#stores.audit.write({ actorType: "user", actorId: record.userId, action: "token.logout", ip });
  }

  /**
   * Metoda wydaje zalogowanemu użytkownikowi token długoterminowy do pracy automatycznej. Token
   * działa jako Bearer we wszystkich usługach do czasu unieważnienia, a jego jawna wartość jest
   * widoczna tylko w wyniku tej metody. Wydać go może wyłącznie token sesji, nie inny token długoterminowy.
   */
  async createLongLived(principal: Principal, name: string, ttlDays: number, ip: string): Promise<{ token: string; record: TokenRecord }> {
    if (principal.kind !== "access") throw new GatewayError(403, "session_token_required", "Token długoterminowy można wydać tylko po zalogowaniu urządzenia");
    const issued = await this.#stores.tokens.issue({
      kind: "long",
      userId: principal.user.id,
      scopes: DEFAULT_SCOPES,
      ttlSeconds: ttlDays > 0 ? ttlDays * 86400 : 0,
      name: name.trim().slice(0, 80) || "token długoterminowy",
    });
    await this.#stores.audit.write({ actorType: "user", actorId: principal.user.id, action: "long_token.create", target: issued.record.id, detail: issued.record.name, ip });
    return issued;
  }

  /** Metoda zwraca aktywne tokeny długoterminowe użytkownika bez ich wartości. */
  async listLongLived(user: User): Promise<TokenRecord[]> {
    return this.#stores.tokens.listLong(user.id);
  }

  /** Metoda unieważnia token długoterminowy należący do użytkownika. */
  async revokeLongLived(user: User, tokenId: string, ip: string): Promise<void> {
    const record = await this.#stores.tokens.revokeLong(user.id, tokenId);
    if (!record) throw new GatewayError(404, "unknown_token", "Nie znaleziono aktywnego tokenu o podanym identyfikatorze");
    this.invalidateCache();
    await this.#stores.audit.write({ actorType: "user", actorId: user.id, action: "long_token.revoke", target: tokenId, ip });
  }

  /** Metoda sprawdza siłę hasła i zgłasza błąd 400 z opisem pierwszej naruszonej reguły. */
  checkPassword(password: string, email: string): void {
    const min = this.#config.registration.minPasswordLength;
    if (password.length < min) throw new GatewayError(400, "weak_password", `Hasło musi mieć co najmniej ${min} znaków`);
    if (password.length > 256) throw new GatewayError(400, "weak_password", "Hasło może mieć najwyżej 256 znaków");
    if (normalizeEmail(password) === normalizeEmail(email)) throw new GatewayError(400, "weak_password", "Hasło nie może być adresem e-mail");
  }

  /** Metoda rejestruje użytkownika zgodnie z trybem rejestracji: z zaproszenia albo samodzielnie. */
  async register(input: { email: string; name: string; password: string; inviteCode?: string }, ip: string): Promise<User> {
    const mode = this.#config.registration.mode;
    const email = normalizeEmail(input.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) throw new GatewayError(400, "invalid_email", "Adres e-mail jest niepoprawny");
    if (mode === "closed") throw new GatewayError(403, "registration_closed", "Rejestracja jest wyłączona");
    const code = (input.inviteCode ?? "").trim();
    const invitation = code ? await this.#stores.invitations.findValid(code) : undefined;
    if (code && !invitation) throw new GatewayError(400, "invalid_invitation", "Zaproszenie jest nieznane, wygasło albo zostało użyte");
    if (mode === "invite" && !invitation) throw new GatewayError(403, "invitation_required", "Rejestracja wymaga zaproszenia");
    if (invitation && invitation.email !== "" && invitation.email !== email) throw new GatewayError(400, "invalid_invitation", "Zaproszenie jest przeznaczone dla innego adresu e-mail");
    this.checkPassword(input.password, email);
    const plan = invitation?.plan ?? this.#config.registration.defaultPlan;
    if (!(await this.#stores.plans.get(plan))) throw new GatewayError(500, "unknown_plan", `Plan ${plan} nie istnieje`);
    const passwordHash = await hashPassword(input.password, this.#config.security);
    const user = await this.#stores.users.create({ email, name: input.name, passwordHash, plan, isAdmin: invitation?.isAdmin === true });
    if (invitation && !(await this.#stores.invitations.consume(invitation.id, user.id))) {
      await this.#stores.users.update(user.id, { disabled: true });
      throw new GatewayError(400, "invalid_invitation", "Zaproszenie zostało użyte przez kogoś innego");
    }
    await this.#stores.audit.write({ actorType: "user", actorId: user.id, action: "user.register", target: email, detail: invitation ? "invitation" : "open", ip });
    return user;
  }

  /** Metoda loguje użytkownika w przeglądarce; błędne dane, blokada i brak kodu TOTP kończą się błędem 401 lub 429. */
  async login(input: { email: string; password: string; totp?: string }, ip: string, userAgent: string): Promise<{ cookie: string; session: WebSession; user: User }> {
    const user = await this.#stores.users.byEmail(input.email);
    const now = nowSeconds();
    if (!user) {
      await verifyPassword(input.password, await this.#dummyHash);
      await this.#stores.audit.write({ actorType: "anonymous", action: "login.failure", target: normalizeEmail(input.email).slice(0, 200), detail: "unknown_user", ip });
      throw new GatewayError(401, "invalid_credentials", "Adres e-mail lub hasło są niepoprawne");
    }
    if (user.lockedUntil > now)
      throw new GatewayError(429, "account_locked", "Konto jest tymczasowo zablokowane po nieudanych logowaniach", { retry_after: user.lockedUntil - now }, { "retry-after": String(user.lockedUntil - now) });
    const passwordOk = await verifyPassword(input.password, user.passwordHash);
    if (!passwordOk || user.disabled) {
      await this.#stores.users.recordFailure(user.id, this.#config.rateLimit.loginFailuresMax, this.#config.rateLimit.loginLockSeconds);
      await this.#stores.audit.write({ actorType: "anonymous", actorId: user.id, action: "login.failure", target: user.email, detail: user.disabled ? "account_disabled" : "wrong_password", ip });
      throw new GatewayError(401, "invalid_credentials", "Adres e-mail lub hasło są niepoprawne");
    }
    if (user.totpEnabled) {
      if (!input.totp) throw new GatewayError(401, "totp_required", "Podaj kod z aplikacji uwierzytelniającej", { totp_required: true });
      const step = verifyTotp(this.#box.open(user.totpSecret), input.totp);
      if (step === undefined || !(await this.#stores.users.consumeTotpStep(user.id, step))) {
        await this.#stores.users.recordFailure(user.id, this.#config.rateLimit.loginFailuresMax, this.#config.rateLimit.loginLockSeconds);
        await this.#stores.audit.write({ actorType: "anonymous", actorId: user.id, action: "login.failure", target: user.email, detail: "wrong_totp_code", ip });
        throw new GatewayError(401, "invalid_totp", "Kod z aplikacji uwierzytelniającej jest niepoprawny", { totp_required: true });
      }
    }
    await this.#stores.users.recordSuccess(user.id);
    const created = await this.#stores.sessions.create(user.id, this.#config.tokens.webSessionTtlSeconds, ip, userAgent);
    await this.#stores.audit.write({ actorType: "user", actorId: user.id, action: "login.success", target: user.email, ip });
    return { cookie: created.cookie, session: created.session, user: publicUser(user) };
  }

  /** Metoda zwraca użytkownika i sesję dla pliku cookie albo `undefined`, gdy sesja jest nieważna. */
  async sessionFor(cookie: string): Promise<{ user: UserRecord; session: WebSession } | undefined> {
    const session = await this.#stores.sessions.find(cookie);
    if (!session) return undefined;
    const user = await this.#stores.users.byId(session.userId);
    return user && !user.disabled ? { user, session } : undefined;
  }

  /** Metoda zmienia hasło po sprawdzeniu hasła bieżącego i kończy pozostałe sesje oraz tokeny użytkownika. */
  async changePassword(user: UserRecord, current: string, next: string, ip: string): Promise<void> {
    if (!(await verifyPassword(current, user.passwordHash))) throw new GatewayError(401, "invalid_credentials", "Hasło bieżące jest niepoprawne");
    this.checkPassword(next, user.email);
    await this.#stores.users.update(user.id, { passwordHash: await hashPassword(next, this.#config.security) });
    await this.#stores.sessions.destroyAllForUser(user.id);
    await this.#stores.tokens.revokeAllForUser(user.id, false);
    this.invalidateCache();
    await this.#stores.audit.write({ actorType: "user", actorId: user.id, action: "password.change", ip });
  }

  /** Metoda przygotowuje nowy sekret TOTP; sekret zostaje zapisany jako nieaktywny do chwili potwierdzenia kodem. */
  async beginTotp(user: UserRecord): Promise<string> {
    const secret = generateTotpSecret();
    await this.#stores.users.setTotp(user.id, this.#box.seal(secret), false);
    return secret;
  }

  /** Metoda włącza drugi składnik po potwierdzeniu kodem z aplikacji uwierzytelniającej. */
  async confirmTotp(user: UserRecord, code: string, ip: string): Promise<void> {
    if (user.totpSecret === "") throw new GatewayError(400, "totp_not_started", "Najpierw rozpocznij konfigurację drugiego składnika");
    const step = verifyTotp(this.#box.open(user.totpSecret), code);
    if (step === undefined) throw new GatewayError(400, "invalid_totp", "Kod jest niepoprawny");
    await this.#stores.users.setTotp(user.id, user.totpSecret, true);
    await this.#stores.users.consumeTotpStep(user.id, step);
    await this.#stores.audit.write({ actorType: "user", actorId: user.id, action: "totp.enable", ip });
  }

  /** Metoda wyłącza drugi składnik po sprawdzeniu hasła. */
  async disableTotp(user: UserRecord, password: string, ip: string): Promise<void> {
    if (!(await verifyPassword(password, user.passwordHash))) throw new GatewayError(401, "invalid_credentials", "Hasło jest niepoprawne");
    await this.#stores.users.setTotp(user.id, "", false);
    await this.#stores.audit.write({ actorType: "user", actorId: user.id, action: "totp.disable", ip });
  }

  /** Metoda odszyfrowuje sekret TOTP użytkownika na potrzeby strony konfiguracji. */
  totpSecretOf(user: UserRecord): string {
    return user.totpSecret === "" ? "" : this.#box.open(user.totpSecret);
  }

  /** Metoda porównuje dwa teksty w stałym czasie; służy do sprawdzania tokenów CSRF. */
  csrfMatches(expected: string, given: string): boolean {
    return given !== "" && safeEqual(expected, given);
  }
}

export { AuthService, normalizeUserCode };
export type { DeviceResponse, Introspection, PollResult, Principal, TokenResponse };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
