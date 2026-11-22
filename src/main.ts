// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
#!/usr/bin/env bun
// Moduł jest punktem wejścia bramy. Polecenie `serve` uruchamia serwer HTTP z opcjonalnym TLS,
// a pozostałe polecenia wykonują operacje administracyjne bezpośrednio na bazie danych. Konfigurację
// czyta wyłącznie ze zmiennych środowiska i pliku wskazanego zmienną `DANACO_GATEWAY_CONFIG`.

import { createHandler } from "./app.ts";
import { HELP, runAdminCommand } from "./cli.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { createContext } from "./context.ts";

async function serve(): Promise<void> {
  const config = loadConfig();
  const ctx = await createContext(config);
  const handler = createHandler(ctx);
  const tls = config.server.tlsCertFile ? { cert: Bun.file(config.server.tlsCertFile), key: Bun.file(config.server.tlsKeyFile) } : undefined;
  const server = Bun.serve({
    hostname: config.server.host,
    port: config.server.port,
    idleTimeout: 255,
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
  if (!config.server.publicUrl) ctx.log.warn("public_url_not_set", { hint: "Adres strony zatwierdzania kodu urządzenia jest wyprowadzany z żądania; ustaw DANACO_GATEWAY_PUBLIC_URL." });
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
  const port = process.env["DANACO_GATEWAY_PORT"] || "8080";
  const scheme = process.env["DANACO_GATEWAY_TLS_CERT_FILE"] ? "https" : "http";
  try {
    const response = await fetch(`${scheme}://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(4000), tls: { rejectUnauthorized: false } });
    return response.ok ? 0 : 1;
  } catch {
    return 1;
  }
}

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
      env: process.env,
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
