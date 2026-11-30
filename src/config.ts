// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
// Moduł wczytuje konfigurację bramy z pliku JSON oraz ze zmiennych środowiska. Zmienne środowiska
// mają pierwszeństwo przed plikiem, a plik ma pierwszeństwo przed wartościami domyślnymi. Moduł nie
// zawiera żadnych adresów, nazw hostów ani ścieżek zależnych od serwera, na którym działa brama.

import { readFileSync } from "node:fs";
import type { Level } from "./log.ts";

/** Nazwy usług zaplecza, do których brama trasuje żądania zgodnie z umową interfejsu. */
const SERVICE_NAMES = ["mcp", "components", "environments", "sessions", "runners", "channels", "marketplace"] as const;

type ServiceName = (typeof SERVICE_NAMES)[number];
type RegistrationMode = "invite" | "open" | "closed";

/** Interfejs opisuje zaplecze: adres bazowy, klucz usługi wysyłany do zaplecza oraz limit czasu odpowiedzi. */
interface BackendConfig {
  url: string;
  key: string;
  timeoutSeconds: number;
}

/** Interfejs opisuje model udostępniany przez punkt `GET /v1/models`. */
interface ModelInfo {
  id: string;
  displayName: string;
}

/** Interfejs zawiera ustawienia pośrednictwa modeli: dostawcę, aliasy, rotację kont oraz limity wewnętrzne. */
interface ProviderConfig {
  baseUrl: string;
  apiVersion: string;
  extraHeaders: Record<string, string>;
  tokenExtraHeaders: Record<string, string>;
  oauthTokenUrl: string;
  oauthClientId: string;
  egressProxyUrl: string;
  aliasEnabled: boolean;
  aliasClientPrefix: string;
  aliasUpstreamPrefix: string;
  excludingStatusCodes: number[];
  replaceStatusCodes: number[];
  unknownResetInitialSeconds: number;
  unknownResetMaxSeconds: number;
  exclusionMaxSeconds: number;
  rotationMaxSeconds: number;
  balanceInflightWeight: number;
  mainSessionReserveThreshold: number;
  mainSessionReserveMaxShare: number;
  mainSessionIdleSeconds: number;
  responseHeadersAllowed: string[];
  requestTimeoutSeconds: number;
  gatewayConcurrentRequests: number;
  queueMax: number;
  queueTimeoutSeconds: number;
  refreshMarginSeconds: number;
}

/** Interfejs opisuje pełną konfigurację bramy po odczycie, sprawdzeniu i uzupełnieniu wartości domyślnych. */
interface GatewayConfig {
  server: {
    host: string;
    port: number;
    publicUrl: string;
    trustProxyHeaders: boolean;
    tlsCertFile: string;
    tlsKeyFile: string;
    maxBodyBytes: number;
  };
  database: { url: string };
  masterKey: Uint8Array;
  registration: { mode: RegistrationMode; defaultPlan: string; inviteTtlSeconds: number; minPasswordLength: number };
  tokens: {
    accessTtlSeconds: number;
    refreshTtlSeconds: number;
    deviceCodeTtlSeconds: number;
    deviceIntervalSeconds: number;
    webSessionTtlSeconds: number;
    cacheSeconds: number;
  };
  rateLimit: {
    unauthenticatedPerMinute: number;
    loginFailuresMax: number;
    loginLockSeconds: number;
  };
  provider: ProviderConfig;
  models: ModelInfo[];
  backends: Partial<Record<ServiceName, BackendConfig>>;
  logLevel: Level;
}

/** Wyjątek zgłaszany, gdy konfiguracja jest niepoprawna; komunikat wylicza wszystkie wykryte błędy. */
class ConfigError extends Error {
  constructor(problems: string[]) {
    super(`Konfiguracja bramy jest niepoprawna: ${problems.join("; ")}`);
    this.name = "ConfigError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

const ENV_PREFIX = "DANACO_GATEWAY_";

/** Klasa czyta pojedyncze ustawienia z pliku i ze środowiska oraz zbiera błędy walidacji. */
class Reader {
  readonly problems: string[] = [];
  readonly #env: Env;
  readonly #file: Record<string, unknown>;

  constructor(env: Env, file: Record<string, unknown>) {
    this.#env = env;
    this.#file = file;
  }

  /** Metoda zwraca surową wartość z pliku dla ścieżki z kropkami albo `undefined`. */
  fileValue(path: string): unknown {
    let node: unknown = this.#file;
    for (const part of path.split(".")) {
      if (typeof node !== "object" || node === null) return undefined;
      node = (node as Record<string, unknown>)[part];
    }
    return node;
  }

  /** Metoda zwraca wartość tekstową zmiennej środowiska, z obsługą wariantu `_FILE` wskazującego plik sekretu. */
  env(name: string): string | undefined {
    const direct = this.#env[ENV_PREFIX + name];
    if (direct !== undefined && direct !== "") return direct;
    const path = this.#env[`${ENV_PREFIX}${name}_FILE`];
    if (path) {
      try {
        return readFileSync(path, "utf8").trim();
      } catch {
        this.problems.push(`nie można odczytać pliku wskazanego zmienną ${ENV_PREFIX}${name}_FILE`);
      }
    }
    return undefined;
  }

  text(name: string, path: string, fallback: string): string {
    const fromEnv = this.env(name);
    if (fromEnv !== undefined) return fromEnv;
    const fromFile = this.fileValue(path);
    return typeof fromFile === "string" ? fromFile : fallback;
  }

  number(name: string, path: string, fallback: number, min = 0): number {
    const fromEnv = this.env(name);
    const raw = fromEnv !== undefined ? fromEnv : this.fileValue(path);
    if (raw === undefined) return fallback;
    const value = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(value) || value < min) {
      this.problems.push(`wartość ${ENV_PREFIX}${name} (${path}) musi być liczbą nie mniejszą niż ${min}`);
      return fallback;
    }
    return value;
  }

  bool(name: string, path: string, fallback: boolean): boolean {
    const fromEnv = this.env(name);
    const raw = fromEnv !== undefined ? fromEnv : this.fileValue(path);
    if (raw === undefined) return fallback;
    if (typeof raw === "boolean") return raw;
    return ["1", "true", "yes", "tak", "on"].includes(String(raw).toLowerCase());
  }

  list(name: string, path: string, fallback: string[]): string[] {
    const fromEnv = this.env(name);
    if (fromEnv !== undefined)
      return fromEnv
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "");
    const raw = this.fileValue(path);
    return Array.isArray(raw) ? raw.map(String) : fallback;
  }

  record(name: string, path: string): Record<string, string> {
    const fromEnv = this.env(name);
    let raw: unknown = this.fileValue(path);
    if (fromEnv !== undefined) {
      try {
        raw = JSON.parse(fromEnv) as unknown;
      } catch {
        this.problems.push(`wartość ${ENV_PREFIX}${name} musi być obiektem JSON`);
        return {};
      }
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw as Record<string, unknown>).map(([key, value]) => [key.toLowerCase(), String(value)]));
  }
}

/** Funkcja dekoduje klucz główny zapisany szesnastkowo (64 znaki) albo w base64 (32 bajty). */
function decodeMasterKey(text: string): Uint8Array | undefined {
  const trimmed = text.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return new Uint8Array(Buffer.from(trimmed, "hex"));
  const decoded = Buffer.from(trimmed, "base64");
  return decoded.length === 32 ? new Uint8Array(decoded) : undefined;
}

/** Funkcja usuwa końcowe ukośniki z adresu bazowego. */
function trimUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Funkcja wczytuje konfigurację z podanego źródła zmiennych oraz opcjonalnego pliku JSON wskazanego zmienną `DANACO_GATEWAY_CONFIG`. */
function loadConfig(env: Env = process.env, overrides: Record<string, unknown> = {}): GatewayConfig {
  let file: Record<string, unknown> = overrides;
  const filePath = env[`${ENV_PREFIX}CONFIG`];
  const problems: string[] = [];
  if (filePath && Object.keys(overrides).length === 0) {
    try {
      file = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    } catch (error) {
      problems.push(`nie można wczytać pliku konfiguracji ${filePath}: ${(error as Error).message}`);
    }
  }
  const r = new Reader(env, file);
  r.problems.push(...problems);

  const masterText = r.text("MASTER_KEY", "secrets.master_key", "");
  let masterKey: Uint8Array = new Uint8Array(32);
  if (masterText === "") r.problems.push(`brak klucza głównego: ustaw ${ENV_PREFIX}MASTER_KEY albo ${ENV_PREFIX}MASTER_KEY_FILE (64 znaki szesnastkowe albo 32 bajty w base64)`);
  else {
    const decoded = decodeMasterKey(masterText);
    if (decoded) masterKey = decoded;
    else r.problems.push("klucz główny musi mieć 32 bajty (64 znaki szesnastkowe albo base64)");
  }

  const mode = r.text("REGISTRATION_MODE", "registration.mode", "invite") as RegistrationMode;
  if (!["invite", "open", "closed"].includes(mode)) r.problems.push("tryb rejestracji musi mieć wartość invite, open albo closed");

  const level = r.text("LOG_LEVEL", "logging.level", "info") as Level;
  if (!["debug", "info", "warn", "error"].includes(level)) r.problems.push("poziom dziennika musi mieć wartość debug, info, warn albo error");

  const backends: Partial<Record<ServiceName, BackendConfig>> = {};
  for (const service of SERVICE_NAMES) {
    const upper = service.toUpperCase();
    const url = r.text(`BACKEND_${upper}_URL`, `backends.${service}.url`, "");
    if (url === "") continue;
    try {
      new URL(url);
    } catch {
      r.problems.push(`adres zaplecza ${service} nie jest poprawnym adresem URL`);
      continue;
    }
    backends[service] = {
      url: trimUrl(url),
      key: r.text(`BACKEND_${upper}_KEY`, `backends.${service}.key`, ""),
      timeoutSeconds: r.number(`BACKEND_${upper}_TIMEOUT_SECONDS`, `backends.${service}.timeout_seconds`, 300, 1),
    };
  }

  const modelIds = r.list("MODELS", "models.ids", []);
  const fileModels = r.fileValue("models.list");
  const models: ModelInfo[] = modelIds.map((id) => ({ id, displayName: id }));
  if (models.length === 0 && Array.isArray(fileModels))
    for (const entry of fileModels as Array<Record<string, unknown>>) {
      const id = typeof entry === "string" ? entry : String(entry["id"] ?? "");
      if (id) models.push({ id, displayName: typeof entry === "object" ? String(entry["display_name"] ?? id) : id });
    }

  const provider: ProviderConfig = {
    baseUrl: trimUrl(r.text("PROVIDER_BASE_URL", "provider.base_url", "https://api.anthropic.com")),
    apiVersion: r.text("PROVIDER_API_VERSION", "provider.api_version", "2023-06-01"),
    extraHeaders: r.record("PROVIDER_EXTRA_HEADERS", "provider.extra_headers"),
    tokenExtraHeaders: r.record("PROVIDER_TOKEN_EXTRA_HEADERS", "provider.token_extra_headers"),
    oauthTokenUrl: r.text("PROVIDER_OAUTH_TOKEN_URL", "provider.oauth_token_url", ""),
    oauthClientId: r.text("PROVIDER_OAUTH_CLIENT_ID", "provider.oauth_client_id", ""),
    egressProxyUrl: r.text("EGRESS_PROXY_URL", "provider.egress_proxy_url", ""),
    aliasEnabled: r.bool("MODEL_ALIAS_ENABLED", "models.alias_enabled", false),
    aliasClientPrefix: r.text("MODEL_ALIAS_CLIENT_PREFIX", "models.alias_client_prefix", "danaco-"),
    aliasUpstreamPrefix: r.text("MODEL_ALIAS_UPSTREAM_PREFIX", "models.alias_upstream_prefix", "claude-"),
    excludingStatusCodes: r.list("EXCLUDING_STATUS_CODES", "provider.excluding_status_codes", ["401", "403", "429"]).map(Number),
    replaceStatusCodes: r.list("REPLACE_STATUS_CODES", "provider.replace_status_codes", ["401", "403"]).map(Number),
    unknownResetInitialSeconds: r.number("UNKNOWN_RESET_INITIAL_SECONDS", "provider.unknown_reset_initial_seconds", 60, 1),
    unknownResetMaxSeconds: r.number("UNKNOWN_RESET_MAX_SECONDS", "provider.unknown_reset_max_seconds", 3600, 1),
    exclusionMaxSeconds: r.number("EXCLUSION_MAX_SECONDS", "provider.exclusion_max_seconds", 3024000, 1),
    rotationMaxSeconds: r.number("ROTATION_MAX_SECONDS", "provider.rotation_max_seconds", 120, 0),
    balanceInflightWeight: r.number("BALANCE_INFLIGHT_WEIGHT", "provider.balance_inflight_weight", 0.01, 0),
    mainSessionReserveThreshold: r.number("MAIN_SESSION_RESERVE_THRESHOLD", "provider.main_session_reserve_threshold", 0.9, 0),
    mainSessionReserveMaxShare: r.number("MAIN_SESSION_RESERVE_MAX_SHARE", "provider.main_session_reserve_max_share", 0.5, 0),
    mainSessionIdleSeconds: r.number("MAIN_SESSION_IDLE_SECONDS", "provider.main_session_idle_seconds", 3600, 1),
    responseHeadersAllowed: r.list("RESPONSE_HEADERS_ALLOWED", "provider.response_headers_allowed", [
      "content-type",
      "content-encoding",
      "cache-control",
      "date",
      "retry-after",
      "request-id",
      "x-request-id",
      "x-should-retry",
    ]),
    requestTimeoutSeconds: r.number("PROVIDER_TIMEOUT_SECONDS", "provider.timeout_seconds", 600, 1),
    gatewayConcurrentRequests: r.number("GATEWAY_CONCURRENT_REQUESTS", "provider.gateway_concurrent_requests", 4000, 1),
    queueMax: r.number("CLIENT_QUEUE_MAX", "provider.client_queue_max", 1000, 0),
    queueTimeoutSeconds: r.number("CLIENT_QUEUE_TIMEOUT_SECONDS", "provider.client_queue_timeout_seconds", 30, 0),
    refreshMarginSeconds: r.number("PROVIDER_REFRESH_MARGIN_SECONDS", "provider.refresh_margin_seconds", 300, 0),
  };

  const config: GatewayConfig = {
    server: {
      host: r.text("HOST", "server.host", "0.0.0.0"),
      port: r.number("PORT", "server.port", 8080, 0),
      publicUrl: trimUrl(r.text("PUBLIC_URL", "server.public_url", "")),
      trustProxyHeaders: r.bool("TRUST_PROXY_HEADERS", "server.trust_proxy_headers", false),
      tlsCertFile: r.text("TLS_CERT_FILE", "server.tls_cert_file", ""),
      tlsKeyFile: r.text("TLS_KEY_FILE", "server.tls_key_file", ""),
      maxBodyBytes: r.number("MAX_BODY_BYTES", "server.max_body_bytes", 64 * 1024 * 1024, 1024),
    },
    database: { url: r.text("DATABASE_URL", "database.url", "sqlite:./data/gateway.sqlite") },
    masterKey,
    registration: {
      mode,
      defaultPlan: r.text("DEFAULT_PLAN", "registration.default_plan", "standard"),
      inviteTtlSeconds: r.number("INVITE_TTL_SECONDS", "registration.invite_ttl_seconds", 7 * 86400, 60),
      minPasswordLength: r.number("MIN_PASSWORD_LENGTH", "registration.min_password_length", 12, 8),
    },
    tokens: {
      accessTtlSeconds: r.number("ACCESS_TOKEN_TTL_SECONDS", "tokens.access_ttl_seconds", 3600, 30),
      refreshTtlSeconds: r.number("REFRESH_TOKEN_TTL_SECONDS", "tokens.refresh_ttl_seconds", 30 * 86400, 60),
      deviceCodeTtlSeconds: r.number("DEVICE_CODE_TTL_SECONDS", "tokens.device_code_ttl_seconds", 600, 30),
      deviceIntervalSeconds: r.number("DEVICE_INTERVAL_SECONDS", "tokens.device_interval_seconds", 5, 1),
      webSessionTtlSeconds: r.number("WEB_SESSION_TTL_SECONDS", "tokens.web_session_ttl_seconds", 12 * 3600, 60),
      cacheSeconds: r.number("TOKEN_CACHE_SECONDS", "tokens.cache_seconds", 15, 0),
    },
    rateLimit: {
      unauthenticatedPerMinute: r.number("UNAUTHENTICATED_PER_MINUTE", "rate_limit.unauthenticated_per_minute", 30, 1),
      loginFailuresMax: r.number("LOGIN_FAILURES_MAX", "rate_limit.login_failures_max", 8, 1),
      loginLockSeconds: r.number("LOGIN_LOCK_SECONDS", "rate_limit.login_lock_seconds", 900, 1),
    },
    provider,
    models,
    backends,
    logLevel: level,
  };
  if (config.server.publicUrl !== "") {
    try {
      new URL(config.server.publicUrl);
    } catch {
      r.problems.push("adres publiczny bramy nie jest poprawnym adresem URL");
    }
  }
  if ((config.server.tlsCertFile === "") !== (config.server.tlsKeyFile === "")) r.problems.push("certyfikat i klucz TLS muszą być podane razem");
  if (provider.excludingStatusCodes.some((code) => !Number.isInteger(code)) || provider.replaceStatusCodes.some((code) => !Number.isInteger(code)))
    r.problems.push("listy kodów stanu muszą zawierać liczby całkowite");
  if (r.problems.length > 0) throw new ConfigError(r.problems);
  return config;
}

export { ConfigError, SERVICE_NAMES, loadConfig };
export type { BackendConfig, GatewayConfig, ModelInfo, ProviderConfig, RegistrationMode, ServiceName };
