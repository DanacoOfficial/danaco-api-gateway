// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/migrations.ts
// Responsibility:   Database schema migrations.
// Dependencies:     none
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera uporządkowaną listę migracji schematu bazy danych. Instrukcje używają typów
// wspólnych dla SQLite i PostgreSQL: tekst, liczba całkowita oraz duża liczba całkowita. Czas jest
// zapisywany jako liczba sekund od epoki uniksowej, a wartości logiczne jako 0 albo 1.

/** Interfejs opisuje jedną migrację: numer, nazwę i instrukcje wykonywane w jednej transakcji. */
interface Migration {
  version: number;
  name: string;
  statements: string[];
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "schemat początkowy",
    statements: [
      `CREATE TABLE plans (
        name TEXT PRIMARY KEY,
        description TEXT NOT NULL DEFAULT '',
        requests_per_minute INTEGER NOT NULL DEFAULT 120,
        concurrent_requests INTEGER NOT NULL DEFAULT 8,
        daily_token_limit BIGINT NOT NULL DEFAULT 0,
        monthly_token_limit BIGINT NOT NULL DEFAULT 0,
        allowed_models TEXT NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL
      )`,
      `CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        plan TEXT NOT NULL,
        is_admin INTEGER NOT NULL DEFAULT 0,
        disabled INTEGER NOT NULL DEFAULT 0,
        totp_secret TEXT NOT NULL DEFAULT '',
        totp_enabled INTEGER NOT NULL DEFAULT 0,
        totp_last_step BIGINT NOT NULL DEFAULT 0,
        failed_logins INTEGER NOT NULL DEFAULT 0,
        locked_until BIGINT NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        last_login_at BIGINT NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE invitations (
        id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL DEFAULT '',
        plan TEXT NOT NULL,
        is_admin INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        used_at BIGINT NOT NULL DEFAULT 0,
        used_by TEXT NOT NULL DEFAULT '',
        revoked INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE web_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        csrf TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        ip TEXT NOT NULL DEFAULT '',
        user_agent TEXT NOT NULL DEFAULT ''
      )`,
      "CREATE INDEX web_sessions_user ON web_sessions (user_id)",
      `CREATE TABLE device_codes (
        id TEXT PRIMARY KEY,
        device_hash TEXT NOT NULL UNIQUE,
        user_code TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        user_id TEXT NOT NULL DEFAULT '',
        client_name TEXT NOT NULL DEFAULT '',
        interval_seconds INTEGER NOT NULL,
        last_poll_at BIGINT NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL
      )`,
      `CREATE TABLE tokens (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        user_id TEXT NOT NULL,
        family_id TEXT NOT NULL DEFAULT '',
        scopes TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL DEFAULT '',
        hint TEXT NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL DEFAULT 0,
        last_used_at BIGINT NOT NULL DEFAULT 0,
        used_at BIGINT NOT NULL DEFAULT 0,
        revoked_at BIGINT NOT NULL DEFAULT 0
      )`,
      "CREATE INDEX tokens_user ON tokens (user_id, kind)",
      "CREATE INDEX tokens_family ON tokens (family_id)",
      `CREATE TABLE service_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        key_hash TEXT NOT NULL UNIQUE,
        created_at BIGINT NOT NULL,
        revoked_at BIGINT NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE provider_accounts (
        name TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        credential TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        expires_at BIGINT NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      )`,
      `CREATE TABLE usage_daily (
        day TEXT NOT NULL,
        user_id TEXT NOT NULL,
        account TEXT NOT NULL,
        model TEXT NOT NULL,
        requests BIGINT NOT NULL DEFAULT 0,
        unknown_requests BIGINT NOT NULL DEFAULT 0,
        input_tokens BIGINT NOT NULL DEFAULT 0,
        output_tokens BIGINT NOT NULL DEFAULT 0,
        cache_read_input_tokens BIGINT NOT NULL DEFAULT 0,
        cache_creation_input_tokens BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (day, user_id, account, model)
      )`,
      "CREATE INDEX usage_daily_user ON usage_daily (user_id, day)",
      `CREATE TABLE audit_log (
        id TEXT PRIMARY KEY,
        ts BIGINT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        ip TEXT NOT NULL DEFAULT ''
      )`,
      "CREATE INDEX audit_log_ts ON audit_log (ts)",
    ],
  },
];

export { MIGRATIONS };
export type { Migration };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
