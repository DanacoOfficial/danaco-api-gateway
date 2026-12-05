// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/cli.ts
// Responsibility:   Administration commands of the command line: users, invitations, tokens, provider accounts, plans, keys, usage, audit.
// Dependencies:     ./admin.ts, ./context.ts, ./models/registry.ts, ./util.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera polecenia wiersza poleceń do administrowania bramą: użytkownicy, zaproszenia, tokeny,
// konta dostawców, plany i limity, klucze usług, zaplecza, zużycie oraz dziennik audytu. Polecenia
// działają bezpośrednio na bazie danych wskazanej konfiguracją, więc nie wymagają działającej bramy.
// Sekrety są pobierane ze standardowego wejścia albo ze zmiennej środowiska, nigdy z argumentów.

import { AdminService } from "./admin.ts";
import type { Actor } from "./admin.ts";
import type { AppContext } from "./context.ts";
import type { Credential } from "./models/registry.ts";
import { GatewayError } from "./util.ts";

/** Interfejs opisuje wejście i wyjście poleceń; testy podstawiają własne funkcje. */
interface CliIo {
  readStdin(): Promise<string>;
  out(line: string): void;
  env: Readonly<Record<string, string | undefined>>;
}

/** Interfejs opisuje przetworzony wiersz poleceń: argumenty pozycyjne i opcje. */
interface Parsed {
  positional: string[];
  flags: Map<string, string | true>;
}

const HELP = `Użycie: danaco-api-gateway <polecenie> [opcje]

Polecenia serwera:
  serve                                  uruchamia bramę
  migrate                                stosuje migracje bazy danych
  config check                           sprawdza konfigurację

Polecenia administracyjne (opcja --json zwraca JSON):
  users list | create | set-plan | disable | enable | grant-admin | revoke-admin | reset-password | reset-totp | revoke-access
  invitations list | create | revoke
  tokens list | revoke
  providers list | add | remove | disable | enable | clear
  plans list | save
  service-keys list | create | revoke
  backends list
  usage [--user U] [--period RRRR-MM]
  audit [--limit N] [--action PRZEDROSTEK]

Hasła i poświadczenia kont dostawców podaje się na standardowym wejściu (opcja --stdin)
albo w zmiennej środowiska wskazanej opcją --secret-env NAZWA.`;

/** Funkcja rozdziela argumenty wiersza poleceń na pozycyjne i opcje w postaci `--nazwa wartość` albo `--nazwa=wartość`. */
function parse(args: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split("=", 2);
      if (inline !== undefined) flags.set(name ?? "", inline);
      else {
        const next = args[index + 1];
        if (next !== undefined && !next.startsWith("--") && !["json", "admin", "stdin"].includes(name ?? "")) {
          flags.set(name ?? "", next);
          index += 1;
        } else flags.set(name ?? "", true);
      }
    } else positional.push(arg);
  }
  return { positional, flags };
}

/** Funkcja zwraca wartość tekstową opcji albo `undefined`, gdy opcji brak lub jest przełącznikiem. */
function flag(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

/** Funkcja zwraca wartość wymaganej opcji i zgłasza błąd 400, gdy opcji brak. */
function need(parsed: Parsed, name: string): string {
  const value = flag(parsed, name);
  if (value === undefined || value === "") throw new GatewayError(400, "missing_option", `Brak wymaganej opcji --${name}`);
  return value;
}

/** Funkcja zapisuje czas w sekundach epoki w formacie ISO 8601 albo znak `-` dla wartości zerowej. */
function iso(seconds: number): string {
  return seconds > 0 ? new Date(seconds * 1000).toISOString() : "-";
}

/** Funkcja czyta sekret ze standardowego wejścia (`--stdin`) albo ze zmiennej środowiska (`--secret-env`). */
async function readSecret(parsed: Parsed, io: CliIo): Promise<string> {
  const envName = flag(parsed, "secret-env");
  if (envName) {
    const value = io.env[envName];
    if (!value) throw new GatewayError(400, "missing_secret", `Zmienna środowiska ${envName} jest pusta`);
    return value;
  }
  if (parsed.flags.has("stdin")) {
    const text = (await io.readStdin()).replace(/\r?\n$/, "");
    if (text === "") throw new GatewayError(400, "missing_secret", "Standardowe wejście jest puste");
    return text;
  }
  throw new GatewayError(400, "missing_secret", "Podaj sekret opcją --stdin albo --secret-env NAZWA");
}

/** Funkcja wypisuje wiersze jako tabelę tekstową albo jako JSON. */
function printRows(io: CliIo, json: boolean, rows: Array<Record<string, unknown>>): void {
  if (json) {
    io.out(JSON.stringify(rows, null, 2));
    return;
  }
  if (rows.length === 0) {
    io.out("(brak wyników)");
    return;
  }
  const columns = Object.keys(rows[0] ?? {});
  const width = columns.map((column) => Math.max(column.length, ...rows.map((row) => String(row[column] ?? "").length)));
  io.out(columns.map((column, index) => column.toUpperCase().padEnd(width[index] ?? 0)).join("  ").trimEnd());
  for (const row of rows) io.out(columns.map((column, index) => String(row[column] ?? "").padEnd(width[index] ?? 0)).join("  ").trimEnd());
}

/** Funkcja buduje poświadczenie konta dostawcy z rodzaju (`apiKey`, `token`, `oauth`) i sekretu. */
function parseProviderCredential(kind: string, secret: string): Credential {
  if (kind === "apiKey") return { apiKey: secret.trim() };
  if (kind === "token") return { accessToken: secret.trim() };
  let data: { access_token?: string; refresh_token?: string; expires_in?: number };
  try {
    data = JSON.parse(secret) as typeof data;
  } catch {
    throw new GatewayError(400, "invalid_credential", "Poświadczenie oauth musi być obiektem JSON z polami access_token, refresh_token i expires_in");
  }
  return {
    ...(data.access_token ? { accessToken: data.access_token } : {}),
    ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
    expiresAt: data.expires_in ? Math.floor(Date.now() / 1000) + data.expires_in : 1,
  };
}

/** Funkcja wykonuje polecenie administracyjne i zwraca kod wyjścia procesu: zero po powodzeniu. */
async function runAdminCommand(ctx: AppContext, args: string[], io: CliIo): Promise<number> {
  const admin = new AdminService(ctx);
  const actor: Actor = { type: "admin", id: "cli" };
  const parsed = parse(args);
  const [group, action, ...rest] = parsed.positional;
  const json = parsed.flags.has("json");
  const target = rest[0] ?? "";
  /** Funkcja zwraca cel polecenia (pierwszy argument po akcji) albo zgłasza błąd 400, gdy celu brak. */
  const requireTarget = (): string => {
    if (!target) throw new GatewayError(400, "missing_argument", "Brak argumentu polecenia");
    return target;
  };
  try {
    if (group === "users") {
      if (action === "list") printRows(io, json, (await admin.listUsers()).map((user) => ({ id: user.id, email: user.email, name: user.name, plan: user.plan, admin: user.isAdmin, disabled: user.disabled, totp: user.totpEnabled, last_login: iso(user.lastLoginAt) })));
      else if (action === "create") {
        const user = await admin.createUser(actor, { email: need(parsed, "email"), name: flag(parsed, "name") ?? "", password: await readSecret(parsed, io), ...(flag(parsed, "plan") ? { plan: flag(parsed, "plan") as string } : {}), isAdmin: parsed.flags.has("admin") });
        io.out(json ? JSON.stringify(user) : `Utworzono użytkownika ${user.email} (${user.id}), plan ${user.plan}${user.isAdmin ? ", administrator" : ""}.`);
      } else if (action === "set-plan") (await admin.setPlan(actor, requireTarget(), rest[1] ?? ""), io.out("Plan został ustawiony."));
      else if (action === "disable" || action === "enable") (await admin.setDisabled(actor, requireTarget(), action === "disable"), io.out("Stan konta został zmieniony."));
      else if (action === "grant-admin" || action === "revoke-admin") (await admin.setAdmin(actor, requireTarget(), action === "grant-admin"), io.out("Uprawnienie administratora zostało zmienione."));
      else if (action === "reset-password") (await admin.resetPassword(actor, requireTarget(), await readSecret(parsed, io)), io.out("Hasło zostało ustawione, sesje i tokeny użytkownika zostały unieważnione."));
      else if (action === "reset-totp") (await admin.resetTotp(actor, requireTarget()), io.out("Drugi składnik użytkownika został wyłączony, a jego sesje zakończone."));
      else if (action === "revoke-access") (await admin.revokeAllAccess(actor, requireTarget()), io.out("Sesje, tokeny i tokeny długoterminowe użytkownika zostały unieważnione."));
      else throw new GatewayError(400, "unknown_command", HELP);
    } else if (group === "invitations") {
      if (action === "list") printRows(io, json, (await admin.listInvitations()).map((item) => ({ id: item.id, email: item.email || "-", plan: item.plan, admin: item.isAdmin, expires: iso(item.expiresAt), used: item.usedAt > 0, revoked: item.revoked })));
      else if (action === "create") {
        const ttlHours = Number(flag(parsed, "ttl-hours") ?? 0);
        const created = await admin.createInvitation(actor, { ...(flag(parsed, "email") ? { email: flag(parsed, "email") as string } : {}), ...(flag(parsed, "plan") ? { plan: flag(parsed, "plan") as string } : {}), isAdmin: parsed.flags.has("admin"), ...(ttlHours > 0 ? { ttlSeconds: ttlHours * 3600 } : {}) });
        io.out(json ? JSON.stringify({ id: created.invitation.id, code: created.code, url: created.url }) : `Kod zaproszenia (widoczny tylko teraz): ${created.code}\nAdres rejestracji: ${created.url}`);
      } else if (action === "revoke") (await admin.revokeInvitation(actor, requireTarget()), io.out("Zaproszenie zostało unieważnione."));
      else throw new GatewayError(400, "unknown_command", HELP);
    } else if (group === "tokens") {
      if (action === "list") printRows(io, json, (await admin.listLongLivedTokens(flag(parsed, "user"))).map((token) => ({ id: token.id, user: token.email, name: token.name, tail: token.hint, created: iso(token.createdAt), last_used: iso(token.lastUsedAt), expires: iso(token.expiresAt) })));
      else if (action === "revoke") (await admin.revokeToken(actor, requireTarget()), io.out("Token został unieważniony."));
      else throw new GatewayError(400, "unknown_command", HELP);
    } else if (group === "providers") {
      if (action === "list") printRows(io, json, admin.listProviderAccounts().map((account) => ({ name: account.name, kind: account.kind, label: account.label, status: account.status, loaded: account.loaded, inflight: account.inflight, expires: iso(account.expiresAt) })));
      else if (action === "add") {
        const kind = need(parsed, "kind");
        if (kind !== "apiKey" && kind !== "token" && kind !== "oauth") throw new GatewayError(400, "invalid_kind", "Rodzaj konta musi mieć wartość apiKey, token albo oauth");
        await admin.addProviderAccount(actor, { name: need(parsed, "name"), kind, label: flag(parsed, "label") ?? "", credential: parseProviderCredential(kind, await readSecret(parsed, io)) });
        io.out("Konto dostawcy zostało zapisane.");
      } else if (action === "remove") (await admin.removeProviderAccount(actor, requireTarget()), io.out("Konto dostawcy zostało usunięte."));
      else if (action === "disable" || action === "enable") (await admin.setProviderDisabled(actor, requireTarget(), action === "disable"), io.out("Stan konta dostawcy został zmieniony."));
      else if (action === "clear") (await admin.clearProviderExclusions(actor, requireTarget()), io.out("Blokady konta dostawcy zostały zdjęte."));
      else throw new GatewayError(400, "unknown_command", HELP);
    } else if (group === "plans") {
      if (action === "list") printRows(io, json, (await admin.listPlans()).map((plan) => ({ name: plan.name, rpm: plan.requestsPerMinute, concurrent: plan.concurrentRequests, daily_tokens: plan.dailyTokenLimit, monthly_tokens: plan.monthlyTokenLimit, models: plan.allowedModels.join(",") || "*" })));
      else if (action === "save") {
        await admin.savePlan(actor, {
          name: need(parsed, "name"),
          description: flag(parsed, "description") ?? "",
          requestsPerMinute: Number(flag(parsed, "rpm") ?? ctx.config.registration.defaultPlanRequestsPerMinute),
          concurrentRequests: Number(flag(parsed, "concurrent") ?? ctx.config.registration.defaultPlanConcurrentRequests),
          dailyTokenLimit: Number(flag(parsed, "daily") ?? 0),
          monthlyTokenLimit: Number(flag(parsed, "monthly") ?? 0),
          allowedModels: (flag(parsed, "models") ?? "").split(",").map((item) => item.trim()).filter((item) => item !== ""),
        });
        io.out("Plan został zapisany.");
      } else throw new GatewayError(400, "unknown_command", HELP);
    } else if (group === "service-keys") {
      if (action === "list") printRows(io, json, (await admin.listServiceKeys()).map((key) => ({ name: key.name, created: iso(key.createdAt), revoked: key.revoked })));
      else if (action === "create") io.out(json ? JSON.stringify({ name: requireTarget(), key: await admin.createServiceKey(actor, requireTarget()) }) : `Klucz usługi (widoczny tylko teraz): ${await admin.createServiceKey(actor, requireTarget())}`);
      else if (action === "revoke") (await admin.revokeServiceKey(actor, requireTarget()), io.out("Klucz usługi został unieważniony."));
      else throw new GatewayError(400, "unknown_command", HELP);
    } else if (group === "backends" && action === "list") printRows(io, json, admin.backends().map((backend) => ({ service: backend.service, configured: backend.configured, url: backend.url || "-", key: backend.hasKey })));
    else if (group === "usage") printRows(io, json, (await admin.usage({ ...(flag(parsed, "user") ? { userRef: flag(parsed, "user") as string } : {}), ...(flag(parsed, "period") ? { dayPrefix: flag(parsed, "period") as string } : {}) })).map((row) => ({ day: row.day, user: row.userId, account: row.account, model: row.model, requests: row.requests, input: row.inputTokens, output: row.outputTokens })));
    else if (group === "audit") printRows(io, json, (await admin.audit(Number(flag(parsed, "limit") ?? ctx.config.ui.auditCliLimit), flag(parsed, "action"))).map((entry) => ({ time: iso(entry.ts), actor: `${entry.actorType}:${entry.actorId.slice(0, 8)}`, action: entry.action, target: entry.target, detail: entry.detail })));
    else throw new GatewayError(400, "unknown_command", HELP);
    return 0;
  } catch (error) {
    if (error instanceof GatewayError) {
      io.out(`Błąd: ${error.message}`);
      return error.code === "unknown_command" ? 2 : 1;
    }
    throw error;
  }
}

export { HELP, parse, runAdminCommand };
export type { CliIo };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
