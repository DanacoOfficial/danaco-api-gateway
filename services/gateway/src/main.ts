#!/usr/bin/env bun
// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/main.ts
// Responsibility:   Entry point of the gateway: the serve, healthcheck, migrate and administration commands.
// Dependencies:     ./app.ts, ./cli.ts, ./config.ts, ./context.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl

// Moduł jest punktem wejścia bramy. Polecenie `serve` uruchamia serwer HTTP z opcjonalnym TLS,
// a pozostałe polecenia wykonują operacje administracyjne bezpośrednio na bazie danych. Konfigurację
// czyta wyłącznie moduł konfiguracji ze zmiennych środowiska i pliku wskazanego zmienną `CONFIG` (przedrostek zmiennych ustala moduł konfiguracji).

import { createHandler } from "./app.ts";
import { HELP, runAdminCommand } from "./cli.ts";
import { ConfigError, ENV_PREFIX, loadConfig, processEnvironment } from "./config.ts";
import { createContext } from "./context.ts";

/** Funkcja uruchamia serwer HTTP bramy i rejestruje zatrzymanie procesu po sygnałach SIGTERM i SIGINT. */
async function serve(): Promise<void> {
  const config = loadConfig();
  const ctx = await createContext(config);
  const handler = createHandler(ctx);
  const tls = config.server.tlsCertFile ? { cert: Bun.file(config.server.tlsCertFile), key: Bun.file(config.server.tlsKeyFile) } : undefined;
  const server = Bun.serve({
    hostname: config.server.host,
    port: config.server.port,
    idleTimeout: config.server.idleTimeoutSeconds,
    maxRequestBodySize: config.server.maxBodyBytes,
    ...(tls ? { tls } : {}),
    fetch: (request, srv) => handler(request, srv),
  });
  ctx.log.info("gateway_started", {
    host: config.server.host,
    port: server.port,
    tls: tls !== undefined,
    database: config.database.url.startsWith("sqlite") ? "sqlite" : "postgres",
    registration: config.registration.mode,
    backends: Object.keys(config.backends),
    provider_accounts: ctx.registry.usableNames().length,
  });
  if (!config.server.publicUrl) ctx.log.warn("public_url_not_set", { hint: `Adres strony zatwierdzania kodu urządzenia jest wyprowadzany z żądania; ustaw ${ENV_PREFIX}PUBLIC_URL.` });
  /** Funkcja zatrzymuje serwer, zamyka kontekst i kończy proces kodem zero. */
  const stop = async (signal: string): Promise<void> => {
    ctx.log.info("gateway_stopping", { signal });
    await server.stop();
    await ctx.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

/** Funkcja sprawdza zdrowie lokalnie działającej bramy i zwraca kod wyjścia 0 albo 1; służy kontroli zdrowia kontenera. */
async function healthcheck(): Promise<number> {
  try {
    const { server } = loadConfig();
    const scheme = server.tlsCertFile ? "https" : "http";
    const response = await fetch(`${scheme}://${server.healthcheckHost}:${server.port}/readyz`, {
      signal: AbortSignal.timeout(server.healthcheckTimeoutSeconds * 1000),
      tls: { rejectUnauthorized: false },
    });
    return response.ok ? 0 : 1;
  } catch {
    return 1;
  }
}

/** Funkcja wykonuje polecenie podane w wierszu poleceń i zwraca kod wyjścia procesu; wartość ujemna oznacza proces działający dalej. */
async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "healthcheck") return healthcheck();
  if (!command || command === "help" || command === "--help") {
    console.log(HELP);
    return command ? 0 : 2;
  }
  if (command === "serve") {
    await serve();
    return -1;
  }
  const config = loadConfig();
  if (command === "config" && rest[0] === "check") {
    console.log("Konfiguracja jest poprawna.");
    return 0;
  }
  const ctx = await createContext(config);
  try {
    if (command === "migrate") {
      console.log("Migracje zostały zastosowane.");
      return 0;
    }
    return await runAdminCommand(ctx, argv, {
      readStdin: () => Bun.stdin.text(),
      out: (line) => console.log(line),
      env: processEnvironment(),
    });
  } finally {
    await ctx.close();
  }
}

try {
  const code = await main(process.argv.slice(2));
  if (code >= 0) process.exit(code);
} catch (error) {
  if (error instanceof ConfigError) console.error(error.message);
  else console.error(`Błąd: ${(error as Error).message}`);
  process.exit(1);
}

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
