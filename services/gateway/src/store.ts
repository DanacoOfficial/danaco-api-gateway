// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/store.ts
// Responsibility:   Data stores: users, plans, invitations, tokens, device codes, sessions, service keys, provider accounts, usage and audit.
// Dependencies:     ./db.ts, ./util.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera repozytoria danych bramy: użytkowników, plany, zaproszenia, tokeny i klucze dostępu,
// kody urządzeń, sesje przeglądarkowe, klucze usług, konta dostawców, zużycie oraz dziennik audytu.
// Wszystkie zapytania są zapisane we wspólnym dla SQLite i PostgreSQL podzbiorze języka SQL.

import { toNumber } from "./db.ts";
import type { Db } from "./db.ts";
import { GatewayError, newId, newOrderedId, nowSeconds, randomToken, sha256Hex } from "./util.ts";

/** Interfejs opisuje użytkownika bez danych wrażliwych. */
interface User {
  id: string;
  email: string;
  name: string;
  plan: string;
  isAdmin: boolean;
  disabled: boolean;
  totpEnabled: boolean;
  createdAt: number;
  lastLoginAt: number;
}

/** Interfejs opisuje użytkownika wraz z polami wymaganymi do uwierzytelnienia. */
interface UserRecord extends User {
  passwordHash: string;
  totpSecret: string;
  totpLastStep: number;
  failedLogins: number;
  lockedUntil: number;
}

/** Interfejs opisuje plan: limity żądań, limity zużycia tokenów oraz listę dozwolonych modeli. */
interface Plan {
  name: string;
  description: string;
  requestsPerMinute: number;
  concurrentRequests: number;
  dailyTokenLimit: number;
  monthlyTokenLimit: number;
  allowedModels: string[];
}

/** Interfejs opisuje zaproszenie do rejestracji. */
interface Invitation {
  id: string;
  email: string;
  plan: string;
  isAdmin: boolean;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  usedAt: number;
  usedBy: string;
  revoked: boolean;
}

/** Typ wylicza rodzaj tokenu: dostępu, odnowienia albo długoterminowy. */
type TokenKind = "access" | "refresh" | "long";

/** Interfejs opisuje zapisany token; wartość tokenu nie jest przechowywana, tylko jej skrót. */
interface TokenRecord {
  id: string;
  kind: TokenKind;
  userId: string;
  familyId: string;
  scopes: string[];
  name: string;
  hint: string;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number;
  usedAt: number;
  revokedAt: number;
}

/** Interfejs opisuje kod urządzenia w trakcie logowania urządzenia. */
interface DeviceCode {
  id: string;
  userCode: string;
  status: "pending" | "approved" | "denied" | "consumed";
  userId: string;
  clientName: string;
  intervalSeconds: number;
  lastPollAt: number;
  createdAt: number;
  expiresAt: number;
}

/** Interfejs opisuje sesję przeglądarkową zalogowanego użytkownika. */
interface WebSession {
  id: string;
  userId: string;
  csrf: string;
  expiresAt: number;
}

/** Interfejs opisuje wpis dziennika audytu. */
interface AuditEntry {
  id: string;
  ts: number;
  actorType: string;
  actorId: string;
  action: string;
  target: string;
  detail: string;
  ip: string;
}

/** Interfejs opisuje konto dostawcy modeli bez poświadczenia. */
interface ProviderAccountRecord {
  name: string;
  kind: "apiKey" | "token" | "oauth";
  label: string;
  status: "active" | "replace" | "denied" | "disabled";
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
}

/** Interfejs opisuje sumy zużycia z jednego wiersza dziennego licznika. */
interface UsageRow {
  day: string;
  userId: string;
  account: string;
  model: string;
  requests: number;
  unknownRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

const SCOPE_SEPARATOR = " ";
const DEFAULT_SCOPES: readonly string[] = ["models", "code"];

/** Funkcja zamienia wiersz tabeli użytkowników na rekord. */
function toUser(row: Record<string, unknown>): UserRecord {
  return {
    id: String(row["id"]),
    email: String(row["email"]),
    name: String(row["name"]),
    plan: String(row["plan"]),
    isAdmin: toNumber(row["is_admin"]) === 1,
    disabled: toNumber(row["disabled"]) === 1,
    totpEnabled: toNumber(row["totp_enabled"]) === 1,
    createdAt: toNumber(row["created_at"]),
    lastLoginAt: toNumber(row["last_login_at"]),
    passwordHash: String(row["password_hash"]),
    totpSecret: String(row["totp_secret"]),
    totpLastStep: toNumber(row["totp_last_step"]),
    failedLogins: toNumber(row["failed_logins"]),
    lockedUntil: toNumber(row["locked_until"]),
  };
}

/** Funkcja usuwa z rekordu użytkownika pola wrażliwe. */
function publicUser(record: UserRecord): User {
  const { passwordHash: _hash, totpSecret: _secret, totpLastStep: _step, failedLogins: _failed, lockedUntil: _locked, ...user } = record;
  return user;
}

/** Funkcja normalizuje adres e-mail do postaci porównywalnej. */
function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Repozytorium użytkowników obsługuje konta, blokady po nieudanych logowaniach oraz drugi składnik. */
class UserStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Metoda zwraca liczbę użytkowników. */
  async count(): Promise<number> {
    return toNumber((await this.#db.get("SELECT COUNT(*) AS n FROM users"))?.["n"]);
  }

  /** Metoda zapisuje nowego użytkownika i zwraca jego rekord. */
  async create(input: { email: string; name: string; passwordHash: string; plan: string; isAdmin?: boolean }): Promise<User> {
    const email = normalizeEmail(input.email);
    if (await this.byEmail(email)) throw new GatewayError(409, "email_taken", "Konto o tym adresie e-mail już istnieje");
    const now = nowSeconds();
    const id = newId();
    await this.#db.run(
      "INSERT INTO users (id, email, name, password_hash, plan, is_admin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [id, email, input.name.trim() || email, input.passwordHash, input.plan, input.isAdmin ? 1 : 0, now, now],
    );
    return publicUser((await this.byId(id)) as UserRecord);
  }

  /** Metoda zwraca użytkownika po identyfikatorze albo `undefined`. */
  async byId(id: string): Promise<UserRecord | undefined> {
    const row = await this.#db.get("SELECT * FROM users WHERE id = ?", [id]);
    return row ? toUser(row) : undefined;
  }

  /** Metoda zwraca użytkownika po adresie e-mail albo `undefined`. */
  async byEmail(email: string): Promise<UserRecord | undefined> {
    const row = await this.#db.get("SELECT * FROM users WHERE email = ?", [normalizeEmail(email)]);
    return row ? toUser(row) : undefined;
  }

  /** Metoda wyszukuje użytkownika po identyfikatorze albo po adresie e-mail. */
  async find(reference: string): Promise<UserRecord | undefined> {
    return (await this.byId(reference)) ?? (await this.byEmail(reference));
  }

  /** Metoda zwraca publiczne dane wszystkich użytkowników. */
  async list(): Promise<User[]> {
    const rows = await this.#db.all("SELECT * FROM users ORDER BY created_at, email");
    return rows.map((row) => publicUser(toUser(row)));
  }

  /** Metoda zmienia wskazane pola użytkownika. */
  async update(id: string, fields: Partial<{ plan: string; isAdmin: boolean; disabled: boolean; passwordHash: string; name: string }>): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (fields.plan !== undefined) (sets.push("plan = ?"), params.push(fields.plan));
    if (fields.isAdmin !== undefined) (sets.push("is_admin = ?"), params.push(fields.isAdmin ? 1 : 0));
    if (fields.disabled !== undefined) (sets.push("disabled = ?"), params.push(fields.disabled ? 1 : 0));
    if (fields.passwordHash !== undefined) (sets.push("password_hash = ?"), params.push(fields.passwordHash));
    if (fields.name !== undefined) (sets.push("name = ?"), params.push(fields.name));
    if (sets.length === 0) return;
    await this.#db.run(`UPDATE users SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`, [...params, nowSeconds(), id]);
  }

  /** Metoda zapisuje zaszyfrowany sekret drugiego składnika, jego stan i zeruje numer ostatniego kroku. */
  async setTotp(id: string, sealedSecret: string, enabled: boolean): Promise<void> {
    await this.#db.run("UPDATE users SET totp_secret = ?, totp_enabled = ?, totp_last_step = 0, updated_at = ? WHERE id = ?", [sealedSecret, enabled ? 1 : 0, nowSeconds(), id]);
  }

  /** Metoda zapamiętuje numer użytego kroku TOTP i zwraca fałsz, gdy krok został już wykorzystany. */
  async consumeTotpStep(id: string, step: number): Promise<boolean> {
    const changed = await this.#db.get("UPDATE users SET totp_last_step = ? WHERE id = ? AND totp_last_step < ? RETURNING id", [step, id, step]);
    return changed !== undefined;
  }

  /** Metoda zwiększa licznik nieudanych logowań i blokuje konto po przekroczeniu progu. */
  async recordFailure(id: string, max: number, lockSeconds: number): Promise<void> {
    const row = await this.#db.get("UPDATE users SET failed_logins = failed_logins + 1 WHERE id = ? RETURNING failed_logins", [id]);
    if (row && toNumber(row["failed_logins"]) >= max)
      await this.#db.run("UPDATE users SET locked_until = ?, failed_logins = 0 WHERE id = ?", [nowSeconds() + lockSeconds, id]);
  }

  /** Metoda zapisuje udane logowanie: zeruje licznik niepowodzeń i blokadę oraz zapisuje czas logowania. */
  async recordSuccess(id: string): Promise<void> {
    await this.#db.run("UPDATE users SET failed_logins = 0, locked_until = 0, last_login_at = ? WHERE id = ?", [nowSeconds(), id]);
  }
}

/** Funkcja zamienia wiersz tabeli planów na rekord. */
function toPlan(row: Record<string, unknown>): Plan {
  return {
    name: String(row["name"]),
    description: String(row["description"]),
    requestsPerMinute: toNumber(row["requests_per_minute"]),
    concurrentRequests: toNumber(row["concurrent_requests"]),
    dailyTokenLimit: toNumber(row["daily_token_limit"]),
    monthlyTokenLimit: toNumber(row["monthly_token_limit"]),
    allowedModels: String(row["allowed_models"])
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== ""),
  };
}

/** Repozytorium planów przechowuje limity zużycia przypisywane użytkownikom. */
class PlanStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Metoda tworzy plan, jeżeli nie istnieje; istniejący plan pozostaje bez zmian. */
  async ensure(plan: Plan): Promise<void> {
    await this.#db.run(
      `INSERT INTO plans (name, description, requests_per_minute, concurrent_requests, daily_token_limit, monthly_token_limit, allowed_models, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (name) DO NOTHING`,
      [plan.name, plan.description, plan.requestsPerMinute, plan.concurrentRequests, plan.dailyTokenLimit, plan.monthlyTokenLimit, plan.allowedModels.join(","), nowSeconds()],
    );
  }

  /** Metoda zapisuje plan, nadpisując jego limity, gdy plan już istnieje. */
  async save(plan: Plan): Promise<void> {
    await this.#db.run(
      `INSERT INTO plans (name, description, requests_per_minute, concurrent_requests, daily_token_limit, monthly_token_limit, allowed_models, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET description = excluded.description, requests_per_minute = excluded.requests_per_minute,
         concurrent_requests = excluded.concurrent_requests, daily_token_limit = excluded.daily_token_limit,
         monthly_token_limit = excluded.monthly_token_limit, allowed_models = excluded.allowed_models`,
      [plan.name, plan.description, plan.requestsPerMinute, plan.concurrentRequests, plan.dailyTokenLimit, plan.monthlyTokenLimit, plan.allowedModels.join(","), nowSeconds()],
    );
  }

  /** Metoda zwraca plan po nazwie albo `undefined`. */
  async get(name: string): Promise<Plan | undefined> {
    const row = await this.#db.get("SELECT * FROM plans WHERE name = ?", [name]);
    return row ? toPlan(row) : undefined;
  }

  /** Metoda zwraca wszystkie plany. */
  async list(): Promise<Plan[]> {
    return (await this.#db.all("SELECT * FROM plans ORDER BY name")).map(toPlan);
  }
}

/** Funkcja zamienia wiersz tabeli zaproszeń na rekord. */
function toInvitation(row: Record<string, unknown>): Invitation {
  return {
    id: String(row["id"]),
    email: String(row["email"]),
    plan: String(row["plan"]),
    isAdmin: toNumber(row["is_admin"]) === 1,
    createdBy: String(row["created_by"]),
    createdAt: toNumber(row["created_at"]),
    expiresAt: toNumber(row["expires_at"]),
    usedAt: toNumber(row["used_at"]),
    usedBy: String(row["used_by"]),
    revoked: toNumber(row["revoked"]) === 1,
  };
}

/** Repozytorium zaproszeń obsługuje jednorazowe kody rejestracji przechowywane jako skróty. */
class InvitationStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Metoda tworzy zaproszenie i zwraca jego jawny kod, który jest widoczny tylko w tym wywołaniu. */
  async create(input: { email?: string; plan: string; isAdmin?: boolean; createdBy: string; ttlSeconds: number }): Promise<{ code: string; invitation: Invitation }> {
    const code = randomToken("dnc_i_", 18);
    const now = nowSeconds();
    const id = newId();
    await this.#db.run(
      "INSERT INTO invitations (id, code_hash, email, plan, is_admin, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [id, sha256Hex(code), input.email ? normalizeEmail(input.email) : "", input.plan, input.isAdmin ? 1 : 0, input.createdBy, now, now + input.ttlSeconds],
    );
    return { code, invitation: toInvitation((await this.#db.get("SELECT * FROM invitations WHERE id = ?", [id])) as Record<string, unknown>) };
  }

  /** Metoda zwraca ważne zaproszenie dla kodu albo `undefined`, gdy kod jest nieznany, zużyty, unieważniony lub wygasły. */
  async findValid(code: string): Promise<Invitation | undefined> {
    const row = await this.#db.get("SELECT * FROM invitations WHERE code_hash = ?", [sha256Hex(code)]);
    if (!row) return undefined;
    const invitation = toInvitation(row);
    return invitation.revoked || invitation.usedAt > 0 || invitation.expiresAt <= nowSeconds() ? undefined : invitation;
  }

  /** Metoda oznacza zaproszenie jako zużyte i zwraca fałsz, gdy ktoś zużył je wcześniej. */
  async consume(id: string, userId: string): Promise<boolean> {
    const row = await this.#db.get("UPDATE invitations SET used_at = ?, used_by = ? WHERE id = ? AND used_at = 0 AND revoked = 0 RETURNING id", [nowSeconds(), userId, id]);
    return row !== undefined;
  }

  /** Metoda unieważnia zaproszenie i zwraca fałsz, gdy zaproszenia nie ma. */
  async revoke(id: string): Promise<boolean> {
    const row = await this.#db.get("UPDATE invitations SET revoked = 1 WHERE id = ? AND used_at = 0 RETURNING id", [id]);
    return row !== undefined;
  }

  /** Metoda zwraca wszystkie zaproszenia. */
  async list(): Promise<Invitation[]> {
    return (await this.#db.all("SELECT * FROM invitations ORDER BY created_at DESC")).map(toInvitation);
  }
}

/** Funkcja zamienia wiersz tabeli tokenów na rekord. */
function toToken(row: Record<string, unknown>): TokenRecord {
  const scopes = String(row["scopes"]);
  return {
    id: String(row["id"]),
    kind: String(row["kind"]) as TokenKind,
    userId: String(row["user_id"]),
    familyId: String(row["family_id"]),
    scopes: scopes === "" ? [] : scopes.split(SCOPE_SEPARATOR),
    name: String(row["name"]),
    hint: String(row["hint"]),
    createdAt: toNumber(row["created_at"]),
    expiresAt: toNumber(row["expires_at"]),
    lastUsedAt: toNumber(row["last_used_at"]),
    usedAt: toNumber(row["used_at"]),
    revokedAt: toNumber(row["revoked_at"]),
  };
}

const TOKEN_PREFIX: Readonly<Record<TokenKind, string>> = { access: "dnc_at_", refresh: "dnc_rt_", long: "dnc_lt_" };

/** Repozytorium tokenów przechowuje tokeny dostępu, tokeny odnowienia i klucze dostępu użytkowników jako skróty. */
class TokenStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Metoda tworzy token danego rodzaju i zwraca jego jawną wartość razem z rekordem. */
  async issue(input: { kind: TokenKind; userId: string; scopes?: readonly string[]; familyId?: string; ttlSeconds: number; name?: string }): Promise<{ token: string; record: TokenRecord }> {
    const token = randomToken(TOKEN_PREFIX[input.kind], 32);
    const id = newId();
    const now = nowSeconds();
    await this.#db.run(
      "INSERT INTO tokens (id, token_hash, kind, user_id, family_id, scopes, name, hint, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, sha256Hex(token), input.kind, input.userId, input.familyId ?? "", (input.scopes ?? DEFAULT_SCOPES).join(SCOPE_SEPARATOR), input.name ?? "", token.slice(-4), now, input.ttlSeconds > 0 ? now + input.ttlSeconds : 0],
    );
    return { token, record: toToken((await this.#db.get("SELECT * FROM tokens WHERE id = ?", [id])) as Record<string, unknown>) };
  }

  /** Metoda wyszukuje token po wartości jawnej; zwraca rekord niezależnie od ważności. */
  async find(token: string): Promise<TokenRecord | undefined> {
    const row = await this.#db.get("SELECT * FROM tokens WHERE token_hash = ?", [sha256Hex(token)]);
    return row ? toToken(row) : undefined;
  }

  /** Metoda zapisuje czas ostatniego użycia tokenu nie częściej niż co `intervalSeconds`, aby nie obciążać bazy przy każdym żądaniu. */
  async touch(record: TokenRecord, intervalSeconds: number): Promise<void> {
    const now = nowSeconds();
    if (now - record.lastUsedAt < intervalSeconds) return;
    await this.#db.run("UPDATE tokens SET last_used_at = ? WHERE id = ?", [now, record.id]);
  }

  /** Metoda oznacza token odnowienia jako użyty i zwraca fałsz, gdy użyto go wcześniej. */
  async markUsed(id: string): Promise<boolean> {
    const row = await this.#db.get("UPDATE tokens SET used_at = ? WHERE id = ? AND used_at = 0 AND revoked_at = 0 RETURNING id", [nowSeconds(), id]);
    return row !== undefined;
  }

  /** Metoda unieważnia token. */
  async revoke(id: string): Promise<void> {
    await this.#db.run("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at = 0", [nowSeconds(), id]);
  }

  /** Metoda unieważnia wszystkie tokeny rodziny, czyli tokeny dostępu i odnowienia jednego logowania. */
  async revokeFamily(familyId: string): Promise<void> {
    if (familyId === "") return;
    await this.#db.run("UPDATE tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at = 0", [nowSeconds(), familyId]);
  }

  /** Metoda unieważnia wszystkie tokeny użytkownika, z tokenami długoterminowymi włącznie, gdy wskazano `includeLong`. */
  async revokeAllForUser(userId: string, includeLong: boolean): Promise<void> {
    const kinds = includeLong ? "('access', 'refresh', 'long')" : "('access', 'refresh')";
    await this.#db.run(`UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND kind IN ${kinds} AND revoked_at = 0`, [nowSeconds(), userId]);
  }

  /** Metoda zwraca aktywne tokeny długoterminowe użytkownika albo wszystkich użytkowników, gdy nie podano identyfikatora. */
  async listLong(userId?: string): Promise<TokenRecord[]> {
    const rows = userId
      ? await this.#db.all("SELECT * FROM tokens WHERE user_id = ? AND kind = 'long' AND revoked_at = 0 ORDER BY created_at DESC", [userId])
      : await this.#db.all("SELECT * FROM tokens WHERE kind = 'long' AND revoked_at = 0 ORDER BY created_at DESC");
    return rows.map(toToken);
  }

  /** Metoda unieważnia token długoterminowy należący do użytkownika i zwraca jego rekord albo `undefined`. */
  async revokeLong(userId: string, tokenId: string): Promise<TokenRecord | undefined> {
    const row = await this.#db.get("UPDATE tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND kind = 'long' AND revoked_at = 0 RETURNING *", [nowSeconds(), tokenId, userId]);
    return row ? toToken(row) : undefined;
  }

  /** Metoda unieważnia dowolny aktywny token po identyfikatorze; służy administratorowi. */
  async revokeById(tokenId: string): Promise<TokenRecord | undefined> {
    const row = await this.#db.get("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at = 0 RETURNING *", [nowSeconds(), tokenId]);
    return row ? toToken(row) : undefined;
  }

  /** Metoda usuwa z bazy tokeny wygasłe oraz unieważnione dawniej niż wskazana liczba sekund temu. */
  async purge(olderThanSeconds: number): Promise<number> {
    const limit = nowSeconds() - olderThanSeconds;
    return this.#db.run("DELETE FROM tokens WHERE kind <> 'long' AND ((expires_at > 0 AND expires_at < ?) OR (revoked_at > 0 AND revoked_at < ?))", [limit, limit]);
  }
}

/** Funkcja zamienia wiersz tabeli kodów urządzeń na rekord. */
function toDevice(row: Record<string, unknown>): DeviceCode {
  return {
    id: String(row["id"]),
    userCode: String(row["user_code"]),
    status: String(row["status"]) as DeviceCode["status"],
    userId: String(row["user_id"]),
    clientName: String(row["client_name"]),
    intervalSeconds: toNumber(row["interval_seconds"]),
    lastPollAt: toNumber(row["last_poll_at"]),
    createdAt: toNumber(row["created_at"]),
    expiresAt: toNumber(row["expires_at"]),
  };
}

/** Repozytorium kodów urządzeń obsługuje przebieg logowania urządzenia. */
class DeviceStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Metoda zapisuje nowy kod urządzenia wraz z kodem użytkownika i okresem ważności. */
  async create(input: { deviceCode: string; userCode: string; ttlSeconds: number; intervalSeconds: number; clientName: string }): Promise<DeviceCode> {
    const id = newId();
    const now = nowSeconds();
    await this.#db.run(
      "INSERT INTO device_codes (id, device_hash, user_code, status, client_name, interval_seconds, created_at, expires_at) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)",
      [id, sha256Hex(input.deviceCode), input.userCode, input.clientName, input.intervalSeconds, now, now + input.ttlSeconds],
    );
    return toDevice((await this.#db.get("SELECT * FROM device_codes WHERE id = ?", [id])) as Record<string, unknown>);
  }

  /** Metoda zwraca kod urządzenia po kodzie urządzenia albo `undefined`. */
  async byDeviceCode(deviceCode: string): Promise<DeviceCode | undefined> {
    const row = await this.#db.get("SELECT * FROM device_codes WHERE device_hash = ?", [sha256Hex(deviceCode)]);
    return row ? toDevice(row) : undefined;
  }

  /** Metoda zwraca kod urządzenia po kodzie użytkownika albo `undefined`. */
  async byUserCode(userCode: string): Promise<DeviceCode | undefined> {
    const row = await this.#db.get("SELECT * FROM device_codes WHERE user_code = ?", [userCode]);
    return row ? toDevice(row) : undefined;
  }

  /** Metoda przestawia oczekujący kod na zatwierdzony albo odrzucony i zwraca fałsz, gdy kod nie był oczekujący. */
  async decide(id: string, status: "approved" | "denied", userId: string): Promise<boolean> {
    const row = await this.#db.get("UPDATE device_codes SET status = ?, user_id = ? WHERE id = ? AND status = 'pending' AND expires_at > ? RETURNING id", [status, userId, id, nowSeconds()]);
    return row !== undefined;
  }

  /** Metoda zapisuje chwilę ostatniego odpytania i obowiązujący odstęp. */
  async setPolled(id: string, intervalSeconds: number): Promise<void> {
    await this.#db.run("UPDATE device_codes SET last_poll_at = ?, interval_seconds = ? WHERE id = ?", [nowSeconds(), intervalSeconds, id]);
  }

  /** Metoda oznacza zatwierdzony kod jako zużyty i zwraca fałsz, gdy inne żądanie zużyło go wcześniej. */
  async consume(id: string): Promise<boolean> {
    const row = await this.#db.get("UPDATE device_codes SET status = 'consumed' WHERE id = ? AND status = 'approved' RETURNING id", [id]);
    return row !== undefined;
  }

  /** Metoda usuwa kody urządzeń, które wygasły dawniej niż `graceSeconds` temu, i zwraca liczbę usuniętych wierszy. */
  async purge(graceSeconds: number): Promise<number> {
    return this.#db.run("DELETE FROM device_codes WHERE expires_at < ?", [nowSeconds() - graceSeconds]);
  }
}

/** Repozytorium sesji przeglądarkowych przechowuje skróty identyfikatorów sesji i tokeny CSRF. */
class SessionStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Metoda tworzy sesję i zwraca jawny identyfikator przeznaczony do pliku cookie. */
  async create(userId: string, ttlSeconds: number, ip: string, userAgent: string): Promise<{ cookie: string; session: WebSession }> {
    const cookie = randomToken("dnc_s_", 32);
    const csrf = randomToken("", 24);
    const now = nowSeconds();
    await this.#db.run("INSERT INTO web_sessions (id, user_id, csrf, created_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      sha256Hex(cookie),
      userId,
      csrf,
      now,
      now + ttlSeconds,
      ip,
      userAgent.slice(0, 200),
    ]);
    return { cookie, session: { id: sha256Hex(cookie), userId, csrf, expiresAt: now + ttlSeconds } };
  }

  /** Metoda znajduje ważną sesję przeglądarkową po ciasteczku albo zwraca `undefined`. */
  async find(cookie: string): Promise<WebSession | undefined> {
    const row = await this.#db.get("SELECT id, user_id, csrf, expires_at FROM web_sessions WHERE id = ?", [sha256Hex(cookie)]);
    if (!row || toNumber(row["expires_at"]) <= nowSeconds()) return undefined;
    return { id: String(row["id"]), userId: String(row["user_id"]), csrf: String(row["csrf"]), expiresAt: toNumber(row["expires_at"]) };
  }

  /** Metoda niszczy sesję przeglądarkową wskazaną ciasteczkiem. */
  async destroy(cookie: string): Promise<void> {
    await this.#db.run("DELETE FROM web_sessions WHERE id = ?", [sha256Hex(cookie)]);
  }

  /** Metoda niszczy wszystkie sesje przeglądarkowe użytkownika. */
  async destroyAllForUser(userId: string): Promise<void> {
    await this.#db.run("DELETE FROM web_sessions WHERE user_id = ?", [userId]);
  }

  /** Metoda usuwa wygasłe sesje przeglądarkowe i zwraca liczbę usuniętych wierszy. */
  async purge(): Promise<number> {
    return this.#db.run("DELETE FROM web_sessions WHERE expires_at < ?", [nowSeconds()]);
  }
}

/** Repozytorium kluczy usług przechowuje skróty kluczy używanych przez usługi zaplecza do introspekcji. */
class ServiceKeyStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  async create(name: string): Promise<{ key: string; id: string }> {
    if (await this.#db.get("SELECT id FROM service_keys WHERE name = ? AND revoked_at = 0", [name])) throw new GatewayError(409, "service_key_exists", "Klucz usługi o tej nazwie już istnieje");
    const key = randomToken("dnc_sk_", 32);
    const id = newId();
    await this.#db.run("DELETE FROM service_keys WHERE name = ?", [name]);
    await this.#db.run("INSERT INTO service_keys (id, name, key_hash, created_at) VALUES (?, ?, ?, ?)", [id, name, sha256Hex(key), nowSeconds()]);
    return { key, id };
  }

  /** Metoda zwraca nazwę usługi, której przypisano klucz, albo `undefined` dla klucza nieznanego lub unieważnionego. */
  async verify(key: string): Promise<string | undefined> {
    const row = await this.#db.get("SELECT name FROM service_keys WHERE key_hash = ? AND revoked_at = 0", [sha256Hex(key)]);
    return row ? String(row["name"]) : undefined;
  }

  /** Metoda unieważnia klucz usługi i zwraca fałsz, gdy klucza nie ma. */
  async revoke(name: string): Promise<boolean> {
    const row = await this.#db.get("UPDATE service_keys SET revoked_at = ? WHERE name = ? AND revoked_at = 0 RETURNING id", [nowSeconds(), name]);
    return row !== undefined;
  }

  async list(): Promise<Array<{ name: string; createdAt: number; revoked: boolean }>> {
    const rows = await this.#db.all("SELECT name, created_at, revoked_at FROM service_keys ORDER BY name");
    return rows.map((row) => ({ name: String(row["name"]), createdAt: toNumber(row["created_at"]), revoked: toNumber(row["revoked_at"]) > 0 }));
  }
}

/** Funkcja zamienia wiersz tabeli kont dostawcy na rekord. */
function toProvider(row: Record<string, unknown>): ProviderAccountRecord {
  return {
    name: String(row["name"]),
    kind: String(row["kind"]) as ProviderAccountRecord["kind"],
    label: String(row["label"]),
    status: String(row["status"]) as ProviderAccountRecord["status"],
    expiresAt: toNumber(row["expires_at"]),
    createdAt: toNumber(row["created_at"]),
    updatedAt: toNumber(row["updated_at"]),
  };
}

/** Repozytorium kont dostawców przechowuje zaszyfrowane poświadczenia kont używanych do połączeń z modelami. */
class ProviderAccountStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Metoda zapisuje konto dostawcy albo zastępuje istniejące o tej samej nazwie. */
  async save(input: { name: string; kind: ProviderAccountRecord["kind"]; label: string; sealedCredential: string; expiresAt: number }): Promise<void> {
    const now = nowSeconds();
    await this.#db.run(
      `INSERT INTO provider_accounts (name, kind, label, credential, status, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET kind = excluded.kind, label = excluded.label, credential = excluded.credential, status = 'active',
         expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
      [input.name, input.kind, input.label, input.sealedCredential, input.expiresAt, now, now],
    );
  }

  /** Metoda zapisuje nowe poświadczenie konta dostawcy i termin jego ważności. */
  async updateCredential(name: string, sealedCredential: string, expiresAt: number): Promise<void> {
    await this.#db.run("UPDATE provider_accounts SET credential = ?, expires_at = ?, updated_at = ? WHERE name = ?", [sealedCredential, expiresAt, nowSeconds(), name]);
  }

  /** Metoda ustawia stan konta dostawcy i zwraca fałsz, gdy konta nie ma. */
  async setStatus(name: string, status: ProviderAccountRecord["status"]): Promise<boolean> {
    const row = await this.#db.get("UPDATE provider_accounts SET status = ?, updated_at = ? WHERE name = ? RETURNING name", [status, nowSeconds(), name]);
    return row !== undefined;
  }

  /** Metoda usuwa konto dostawcy i zwraca fałsz, gdy konta nie ma. */
  async remove(name: string): Promise<boolean> {
    return (await this.#db.run("DELETE FROM provider_accounts WHERE name = ?", [name])) > 0;
  }

  /** Metoda zwraca wszystkie konta dostawcy. */
  async list(): Promise<ProviderAccountRecord[]> {
    return (await this.#db.all("SELECT name, kind, label, status, expires_at, created_at, updated_at FROM provider_accounts ORDER BY name")).map(toProvider);
  }

  /** Metoda zwraca zaszyfrowane poświadczenie konta albo `undefined`. */
  async credential(name: string): Promise<string | undefined> {
    const row = await this.#db.get("SELECT credential FROM provider_accounts WHERE name = ?", [name]);
    return row ? String(row["credential"]) : undefined;
  }
}

/** Funkcja zwraca klucz dnia w strefie czasu uniwersalnego dla chwili wyrażonej w sekundach. */
function dayKey(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

/** Repozytorium zużycia prowadzi dzienne liczniki żądań i tokenów w rozbiciu na użytkownika, konto dostawcy i model. */
class UsageStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Metoda dodaje zużycie do dziennego licznika użytkownika, konta i modelu. */
  async add(input: { userId: string; account: string; model: string; usage: Partial<Record<"input" | "output" | "cacheRead" | "cacheCreation", number>> | undefined; at?: number }): Promise<void> {
    const usage = input.usage;
    const known = usage !== undefined && Object.keys(usage).length > 0;
    await this.#db.run(
      `INSERT INTO usage_daily (day, user_id, account, model, requests, unknown_requests, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
       ON CONFLICT (day, user_id, account, model) DO UPDATE SET
         requests = usage_daily.requests + 1,
         unknown_requests = usage_daily.unknown_requests + excluded.unknown_requests,
         input_tokens = usage_daily.input_tokens + excluded.input_tokens,
         output_tokens = usage_daily.output_tokens + excluded.output_tokens,
         cache_read_input_tokens = usage_daily.cache_read_input_tokens + excluded.cache_read_input_tokens,
         cache_creation_input_tokens = usage_daily.cache_creation_input_tokens + excluded.cache_creation_input_tokens`,
      [dayKey(input.at ?? nowSeconds()), input.userId, input.account, input.model, known ? 0 : 1, usage?.input ?? 0, usage?.output ?? 0, usage?.cacheRead ?? 0, usage?.cacheCreation ?? 0],
    );
  }

  /** Metoda zwraca sumę tokenów wejściowych i wyjściowych użytkownika w okresie wskazanym przedrostkiem klucza dnia. */
  async tokensFor(userId: string, dayPrefix: string): Promise<number> {
    const row = await this.#db.get("SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS n FROM usage_daily WHERE user_id = ? AND day LIKE ?", [userId, `${dayPrefix}%`]);
    return toNumber(row?.["n"]);
  }

  /** Metoda zwraca wiersze zużycia dla użytkownika albo dnia. */
  async rows(filter: { userId?: string; dayPrefix?: string }): Promise<UsageRow[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.userId) (where.push("user_id = ?"), params.push(filter.userId));
    if (filter.dayPrefix) (where.push("day LIKE ?"), params.push(`${filter.dayPrefix}%`));
    const rows = await this.#db.all(`SELECT * FROM usage_daily ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY day DESC, user_id, account, model`, params);
    return rows.map((row) => ({
      day: String(row["day"]),
      userId: String(row["user_id"]),
      account: String(row["account"]),
      model: String(row["model"]),
      requests: toNumber(row["requests"]),
      unknownRequests: toNumber(row["unknown_requests"]),
      inputTokens: toNumber(row["input_tokens"]),
      outputTokens: toNumber(row["output_tokens"]),
      cacheReadInputTokens: toNumber(row["cache_read_input_tokens"]),
      cacheCreationInputTokens: toNumber(row["cache_creation_input_tokens"]),
    }));
  }
}

/** Repozytorium audytu dopisuje wpisy dziennika audytu i odczytuje ostatnie z nich. */
class AuditStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Metoda zapisuje wpis dziennika audytu. */
  async write(entry: { actorType: "user" | "admin" | "system" | "service" | "anonymous"; actorId?: string; action: string; target?: string; detail?: string; ip?: string }): Promise<void> {
    await this.#db.run("INSERT INTO audit_log (id, ts, actor_type, actor_id, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
      newOrderedId(),
      nowSeconds(),
      entry.actorType,
      entry.actorId ?? "",
      entry.action,
      entry.target ?? "",
      (entry.detail ?? "").slice(0, 1000),
      entry.ip ?? "",
    ]);
  }

  /**
   * Metoda usuwa wpisy dziennika audytu starsze niż `retentionDays` dni i zwraca liczbę usuniętych wierszy. Wartość zero wyłącza retencję
   * (nic nie jest usuwane). Parametr `now` (sekundy epoki) pozwala wstrzyknąć zegar w testach.
   */
  async purge(retentionDays: number, now: number = nowSeconds()): Promise<number> {
    if (retentionDays <= 0) return 0;
    return this.#db.run("DELETE FROM audit_log WHERE ts < ?", [Math.floor(now - retentionDays * 86400)]);
  }

  /** Metoda zwraca liczbę wpisów dziennika audytu; służy diagnostyce i testom. */
  async count(): Promise<number> {
    return toNumber((await this.#db.get("SELECT COUNT(*) AS total FROM audit_log"))?.["total"]);
  }

  /** Metoda zwraca ostatnie wpisy dziennika audytu, opcjonalnie z filtrem po akcji. */
  async recent(limit: number, action?: string): Promise<AuditEntry[]> {
    const rows = action
      ? await this.#db.all("SELECT * FROM audit_log WHERE action LIKE ? ORDER BY id DESC LIMIT ?", [`${action}%`, limit])
      : await this.#db.all("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?", [limit]);
    return rows.map((row) => ({
      id: String(row["id"]),
      ts: toNumber(row["ts"]),
      actorType: String(row["actor_type"]),
      actorId: String(row["actor_id"]),
      action: String(row["action"]),
      target: String(row["target"]),
      detail: String(row["detail"]),
      ip: String(row["ip"]),
    }));
  }
}

/** Interfejs zbiera wszystkie repozytoria bramy zbudowane na jednym połączeniu z bazą danych. */
interface Stores {
  db: Db;
  users: UserStore;
  plans: PlanStore;
  invitations: InvitationStore;
  tokens: TokenStore;
  devices: DeviceStore;
  sessions: SessionStore;
  serviceKeys: ServiceKeyStore;
  providers: ProviderAccountStore;
  usage: UsageStore;
  audit: AuditStore;
}

/** Funkcja buduje komplet repozytoriów na podanym połączeniu z bazą danych. */
function createStores(db: Db): Stores {
  return {
    db,
    users: new UserStore(db),
    plans: new PlanStore(db),
    invitations: new InvitationStore(db),
    tokens: new TokenStore(db),
    devices: new DeviceStore(db),
    sessions: new SessionStore(db),
    serviceKeys: new ServiceKeyStore(db),
    providers: new ProviderAccountStore(db),
    usage: new UsageStore(db),
    audit: new AuditStore(db),
  };
}

export { DEFAULT_SCOPES, createStores, dayKey, normalizeEmail, publicUser };
export type {
  AuditEntry,
  DeviceCode,
  Invitation,
  Plan,
  ProviderAccountRecord,
  Stores,
  TokenKind,
  TokenRecord,
  UsageRow,
  User,
  UserRecord,
  WebSession,
};

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
