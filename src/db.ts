// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
// Moduł udostępnia jednolity dostęp do bazy danych wskazanej adresem w konfiguracji. Obsługiwane są
// SQLite (domyślnie) oraz PostgreSQL. Zapytania zapisuje się ze znakami `?` jako parametrami, a moduł
// zamienia je na parametry numerowane dla PostgreSQL. Moduł zawiera także wykonawcę migracji.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SQL } from "bun";
import { MIGRATIONS } from "./migrations.ts";
import { nowSeconds } from "./util.ts";

type Row = Record<string, unknown>;
type Dialect = "sqlite" | "postgres";

/** Interfejs opisuje operacje na bazie danych wspólne dla połączenia i transakcji. */
interface Db {
  readonly dialect: Dialect;
  all<T = Row>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  get<T = Row>(sql: string, params?: readonly unknown[]): Promise<T | undefined>;
  run(sql: string, params?: readonly unknown[]): Promise<number>;
  tx<T>(work: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Funkcja zamienia kolejne znaki `?` w zapytaniu na parametry `$1`, `$2` i dalsze. */
function numberPlaceholders(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

/** Funkcja rozpoznaje dialekt na podstawie adresu bazy danych. */
function dialectOf(url: string): Dialect {
  if (/^postgres(ql)?:/i.test(url)) return "postgres";
  if (/^sqlite:/i.test(url)) return "sqlite";
  throw new Error("Adres bazy danych musi zaczynać się od sqlite: albo postgres:");
}

/** Funkcja normalizuje adres SQLite: akceptuje formy `sqlite:ścieżka`, `sqlite://ścieżka` i `sqlite::memory:`. */
function sqliteLocation(url: string): string {
  const rest = url.replace(/^sqlite:(\/\/)?/i, "");
  return rest === "" ? ":memory:" : rest;
}

/** Funkcja zwraca liczbę z pola bazy danych, które sterownik mógł zwrócić jako tekst lub liczbę dużą. */
function num(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") return Number(value);
  return 0;
}

class SqlDb implements Db {
  readonly dialect: Dialect;
  readonly #sql: SQL;
  readonly #owned: boolean;

  constructor(sql: SQL, dialect: Dialect, owned: boolean) {
    this.#sql = sql;
    this.dialect = dialect;
    this.#owned = owned;
  }

  #prepare(sql: string): string {
    return this.dialect === "postgres" ? numberPlaceholders(sql) : sql;
  }

  async all<T = Row>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    const rows = (await this.#sql.unsafe(this.#prepare(sql), [...params])) as unknown as T[];
    return Array.from(rows);
  }

  async get<T = Row>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> {
    return (await this.all<T>(sql, params))[0];
  }

  async run(sql: string, params: readonly unknown[] = []): Promise<number> {
    const result = (await this.#sql.unsafe(this.#prepare(sql), [...params])) as unknown as { count?: number };
    return result.count ?? 0;
  }

  async tx<T>(work: (db: Db) => Promise<T>): Promise<T> {
    return (await this.#sql.begin(async (inner) => work(new SqlDb(inner as unknown as SQL, this.dialect, false)))) as T;
  }

  async close(): Promise<void> {
    if (this.#owned) await this.#sql.close();
  }
}

/** Funkcja otwiera połączenie z bazą danych i ustawia parametry pracy właściwe dla dialektu. */
async function openDatabase(url: string): Promise<Db> {
  const dialect = dialectOf(url);
  if (dialect === "sqlite") {
    const location = sqliteLocation(url);
    if (location !== ":memory:") mkdirSync(dirname(location), { recursive: true });
    const sql = new SQL({ adapter: "sqlite", filename: location });
    if (location !== ":memory:") await sql.unsafe("PRAGMA journal_mode = WAL");
    await sql.unsafe("PRAGMA busy_timeout = 5000");
    await sql.unsafe("PRAGMA synchronous = NORMAL");
    return new SqlDb(sql, dialect, true);
  }
  return new SqlDb(new SQL(url), dialect, true);
}

/** Funkcja stosuje wszystkie migracje, których baza jeszcze nie zawiera, i zwraca numery zastosowanych migracji. */
async function migrate(db: Db): Promise<number[]> {
  await db.run("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at BIGINT NOT NULL)");
  const applied: number[] = [];
  for (const migration of MIGRATIONS) {
    await db.tx(async (tx) => {
      if (tx.dialect === "postgres") await tx.run("SELECT pg_advisory_xact_lock(727274)");
      const done = await tx.get("SELECT version FROM schema_migrations WHERE version = ?", [migration.version]);
      if (done) return;
      for (const statement of migration.statements) await tx.run(statement);
      await tx.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)", [migration.version, migration.name, nowSeconds()]);
      applied.push(migration.version);
    });
  }
  return applied;
}

export { migrate, num, numberPlaceholders, openDatabase };
export type { Db, Dialect, Row };
