// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/config.test.ts
// Responsibility:   Tests of the configuration module and of the rule that only this module reads environment variables.
// Dependencies:     bun:test, ../src/config.ts, ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl

// Moduł zawiera testy modułu konfiguracji: typy, wartości domyślne, wymagane ustawienia, walidację zakresów i dokumentację
// zmiennych (wzór `.env.example` i opis w dokumentacji). Test strukturalny pilnuje, że zmienne środowiska czyta wyłącznie
// moduł konfiguracji, a pozostałe moduły i testy dostają wartości przez obiekt konfiguracji.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { ConfigError, ENV_PREFIX, describeSettings, loadConfig } from "../src/config.ts";
import { MASTER_KEY, testConfig } from "./helpers.ts";

const gatewayRoot = join(import.meta.dir, "..");
const repositoryRoot = join(gatewayRoot, "..", "..");
const baseEnv = { [`${ENV_PREFIX}MASTER_KEY`]: MASTER_KEY };

/** Zmienne używane wyłącznie przez plik compose, a nie przez proces bramy. */
const COMPOSE_ONLY = new Set([`${ENV_PREFIX}IMAGE`, `${ENV_PREFIX}BIND`, `${ENV_PREFIX}PUBLISHED_PORT`]);

/** Funkcja zwraca ścieżki plików `.ts` katalogu wraz z podkatalogami, z pominięciem `node_modules`. */
function typescriptFiles(directory: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (name === "node_modules") continue;
    if (statSync(path).isDirectory()) found.push(...typescriptFiles(path));
    else if (name.endsWith(".ts")) found.push(path);
  }
  return found;
}

/** Funkcja zwraca nazwy zmiennych opisanych w pliku `.env.example`, także w wierszach zakomentowanych. */
function documentedVariables(): Set<string> {
  const text = readFileSync(join(repositoryRoot, ".env.example"), "utf8");
  const names = new Set<string>();
  for (const line of text.split("\n")) {
    const match = /^\s*#?\s*(DANACO_API_GATEWAY_[A-Z0-9_]+)=/.exec(line);
    if (match?.[1]) names.add(match[1]);
  }
  return names;
}

describe("opis ustawień", () => {
  const settings = describeSettings();

  test("każde ustawienie ma przedrostek, jednoznaczną nazwę, klucz pliku i typ", () => {
    expect(settings.length).toBeGreaterThan(50);
    const names = settings.map((item) => item.variable);
    expect(new Set(names).size).toBe(names.length);
    for (const item of settings) {
      expect(item.variable.startsWith(ENV_PREFIX)).toBe(true);
      expect(item.variable).toMatch(/^[A-Z0-9_]+$/);
      expect(item.key).toMatch(/^[a-z0-9_]+(\.[a-z0-9_]+)+$/);
      expect(["text", "number", "boolean", "list", "map", "choice", "secret"]).toContain(item.kind);
    }
  });

  test("jedynym wymaganym ustawieniem jest klucz główny, a pozostałe mają wartość domyślną", () => {
    expect(settings.filter((item) => item.required).map((item) => item.variable)).toEqual([`${ENV_PREFIX}MASTER_KEY`]);
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv)).not.toThrow();
  });

  test("plik `.env.example` opisuje dokładnie zmienne modułu konfiguracji i zmienne pliku compose", () => {
    const documented = documentedVariables();
    const declared = new Set(settings.map((item) => item.variable));
    const missing = [...declared].filter((name) => !documented.has(name));
    const unknown = [...documented].filter((name) => !declared.has(name) && !COMPOSE_ONLY.has(name));
    expect(missing).toEqual([]);
    expect(unknown).toEqual([]);
  });

  test("dokumentacja konfiguracji wymienia każdą zmienną", () => {
    const text = readFileSync(join(repositoryRoot, "docs", "configuration.md"), "utf8");
    /** Funkcja zamienia nazwę zmiennej zaplecza na zapis z dokumentacji, w którym nazwa usługi ma postać `<USŁUGA>`. */
    const documentedName = (name: string): string => name.replace(/^(DANACO_API_GATEWAY_BACKEND_)[A-Z]+(_.*)$/, "$1<USŁUGA>$2");
    const missing = settings.map((item) => item.variable).filter((name) => !text.includes(documentedName(name)));
    expect(missing).toEqual([]);
  });

  test("plik przykładowy konfiguracji JSON zawiera tylko klucze znane modułowi konfiguracji", () => {
    const example = JSON.parse(readFileSync(join(repositoryRoot, "deploy", "config.example.json"), "utf8")) as Record<string, unknown>;
    const known = new Set(settings.map((item) => item.key));
    /** Funkcja zbiera ścieżki liści obiektu JSON. */
    const leaves = (node: unknown, prefix: string): string[] =>
      typeof node === "object" && node !== null && !Array.isArray(node) ? Object.entries(node).flatMap(([key, value]) => leaves(value, prefix ? `${prefix}.${key}` : key)) : [prefix];
    const unknown = leaves(example, "").filter((path) => !known.has(path) && !path.startsWith("models.list"));
    expect(unknown).toEqual([]);
    expect(() => loadConfig(baseEnv, example)).not.toThrow();
  });
});

describe("wartości, typy i walidacja", () => {
  test("wartości domyślne nie zawierają adresów serwera ani sekretów", () => {
    const config = testConfig();
    expect(config.server.publicUrl).toBe("");
    expect(config.server.tlsCertFile).toBe("");
    expect(config.backends).toEqual({});
    expect(config.provider.egressProxyUrl).toBe("");
    expect(config.provider.oauthTokenUrl).toBe("");
  });

  test("zmienna środowiska ma pierwszeństwo przed plikiem, a plik przed wartością domyślną", () => {
    const fromDefault = loadConfig(baseEnv);
    const fromFile = loadConfig(baseEnv, { server: { port: 7001 } });
    const fromEnvironment = loadConfig({ ...baseEnv, [`${ENV_PREFIX}PORT`]: "7002" }, { server: { port: 7001 } });
    expect(fromDefault.server.port).toBe(testConfig().server.port);
    expect(fromFile.server.port).toBe(7001);
    expect(fromEnvironment.server.port).toBe(7002);
  });

  test("liczby poza zakresem i teksty zamiast liczb są zgłaszane razem z nazwą zmiennej", () => {
    const env = { ...baseEnv, [`${ENV_PREFIX}PORT`]: "70000", [`${ENV_PREFIX}LOGIN_FAILURES_MAX`]: "0", [`${ENV_PREFIX}ROTATION_MAX_SECONDS`]: "abc" };
    expect(() => loadConfig(env)).toThrow(ConfigError);
    try {
      loadConfig(env);
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain(`${ENV_PREFIX}PORT`);
      expect(message).toContain(`${ENV_PREFIX}LOGIN_FAILURES_MAX`);
      expect(message).toContain(`${ENV_PREFIX}ROTATION_MAX_SECONDS`);
    }
  });

  test("wartość logiczna przyjmuje tylko zapisy angielskie i zgłasza błąd dla innych", () => {
    for (const value of ["1", "true", "yes", "on", "TRUE"]) expect(loadConfig({ ...baseEnv, [`${ENV_PREFIX}TRUST_PROXY_HEADERS`]: value }).server.trustProxyHeaders).toBe(true);
    for (const value of ["0", "false", "no", "off"]) expect(loadConfig({ ...baseEnv, [`${ENV_PREFIX}TRUST_PROXY_HEADERS`]: value }).server.trustProxyHeaders).toBe(false);
    expect(() => loadConfig({ ...baseEnv, [`${ENV_PREFIX}TRUST_PROXY_HEADERS`]: "tak" })).toThrow(ConfigError);
  });

  test("ustawienie z listą wartości dopuszcza tylko wartości z listy", () => {
    expect(loadConfig({ ...baseEnv, [`${ENV_PREFIX}REGISTRATION_MODE`]: "open" }).registration.mode).toBe("open");
    expect(() => loadConfig({ ...baseEnv, [`${ENV_PREFIX}REGISTRATION_MODE`]: "otwarta" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...baseEnv, [`${ENV_PREFIX}LOG_LEVEL`]: "verbose" })).toThrow(ConfigError);
  });

  test("zależności między ustawieniami są sprawdzane: para TLS, adres publiczny i okresy blokad", () => {
    expect(() => loadConfig({ ...baseEnv, [`${ENV_PREFIX}TLS_CERT_FILE`]: "cert.pem" })).toThrow("TLS");
    expect(() => loadConfig({ ...baseEnv, [`${ENV_PREFIX}PUBLIC_URL`]: "to nie adres" })).toThrow("adres publiczny");
    expect(() => loadConfig({ ...baseEnv, [`${ENV_PREFIX}UNKNOWN_RESET_INITIAL_SECONDS`]: "500", [`${ENV_PREFIX}UNKNOWN_RESET_MAX_SECONDS`]: "100" })).toThrow("czasu maksymalnego");
    expect(() => loadConfig({ ...baseEnv, [`${ENV_PREFIX}BACKEND_MCP_URL`]: "zly adres" })).toThrow("zaplecza mcp");
  });

  test("klucz główny przyjmuje 64 znaki szesnastkowe albo 32 bajty w base64 i odrzuca inną długość", () => {
    expect(loadConfig(baseEnv).masterKey).toHaveLength(32);
    expect(loadConfig({ [`${ENV_PREFIX}MASTER_KEY`]: Buffer.alloc(32, 5).toString("base64") }).masterKey).toEqual(new Uint8Array(32).fill(5));
    expect(() => loadConfig({ [`${ENV_PREFIX}MASTER_KEY`]: "krótki" })).toThrow("32 bajty");
  });

  test("wariant `_FILE` czyta wartość z pliku, a brak pliku jest błędem", () => {
    const directory = mkdtempSync(join(tmpdir(), "gateway-test-"));
    try {
      writeFileSync(join(directory, "backend-key"), "klucz-zaplecza\n");
      const config = loadConfig({ ...baseEnv, [`${ENV_PREFIX}BACKEND_MCP_URL`]: "http://backend.example.com", [`${ENV_PREFIX}BACKEND_MCP_KEY_FILE`]: join(directory, "backend-key") });
      expect(config.backends.mcp?.key).toBe("klucz-zaplecza");
      expect(() => loadConfig({ ...baseEnv, [`${ENV_PREFIX}BACKEND_MCP_KEY_FILE`]: join(directory, "brak") })).toThrow(ConfigError);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("listy i mapy są wczytywane ze zmiennych: przecinki dla list, JSON dla map", () => {
    const config = loadConfig({
      ...baseEnv,
      [`${ENV_PREFIX}EXCLUDING_STATUS_CODES`]: "401, 429",
      [`${ENV_PREFIX}PROVIDER_EXTRA_HEADERS`]: '{"X-Test":"1"}',
      [`${ENV_PREFIX}MODELS`]: "m1, m2",
    });
    expect(config.provider.excludingStatusCodes).toEqual([401, 429]);
    expect(config.provider.extraHeaders).toEqual({ "x-test": "1" });
    expect(config.models.map((model) => model.id)).toEqual(["m1", "m2"]);
    expect(() => loadConfig({ ...baseEnv, [`${ENV_PREFIX}PROVIDER_EXTRA_HEADERS`]: "{nie json" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...baseEnv, [`${ENV_PREFIX}EXCLUDING_STATUS_CODES`]: "401,abc" })).toThrow(ConfigError);
  });
});

describe("czytanie środowiska", () => {
  const sourceFiles = typescriptFiles(gatewayRoot).filter((path) => !path.endsWith(join("src", "config.ts")));
  const forbidden = [["process", "env"], ["Bun", "env"], ["import.meta", "env"], ["Deno", "env"]].map((parts) => parts.join("."));

  test("zmienne środowiska czyta wyłącznie moduł konfiguracji", () => {
    const offenders: string[] = [];
    for (const path of sourceFiles) {
      const text = readFileSync(path, "utf8");
      for (const token of forbidden) if (text.includes(token)) offenders.push(`${relative(repositoryRoot, path)}: ${token}`);
    }
    expect(offenders).toEqual([]);
  });

  test("żaden moduł poza konfiguracją nie zawiera nazw zmiennych z przedrostkiem bramy", () => {
    const offenders: string[] = [];
    for (const path of sourceFiles.filter((file) => file.includes(join("gateway", "src")))) {
      if (readFileSync(path, "utf8").includes(ENV_PREFIX)) offenders.push(relative(repositoryRoot, path));
    }
    expect(offenders).toEqual([]);
  });

  test("moduły poza konfiguracją nie zapisują adresów, portów ani ścieżek serwera literałem", () => {
    const patterns = [/["'`]https?:\/\/(?!(?:www\.)?w3\.org)[^"'`\s]+/, /["'`]\/(?:etc|var|usr|home|opt|srv|mnt|root|run)\//, /["'`]localhost\b/, /\b(?:\d{1,3}\.){3}\d{1,3}\b/];
    const offenders: string[] = [];
    for (const path of sourceFiles.filter((file) => file.includes(join("gateway", "src")))) {
      const lines = readFileSync(path, "utf8").split("\n");
      lines.forEach((line, index) => {
        const code = line.replace(/\/\/.*$/, "");
        if (code.trim().startsWith("*") || code.trim().startsWith("/**")) return;
        for (const pattern of patterns) if (pattern.test(code)) offenders.push(`${relative(repositoryRoot, path)}:${index + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
