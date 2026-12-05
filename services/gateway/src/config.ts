// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/config.ts
// Responsibility:   The only module that reads environment variables: typed settings with defaults, required markers and validation.
// Dependencies:     node:fs, ./log.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl

// Moduł jest jedynym miejscem, w którym brama czyta zmienne środowiska i plik konfiguracji. Każde ustawienie ma nazwę
// zmiennej z przedrostkiem `DANACO_API_GATEWAY_`, klucz w pliku JSON, typ, wartość domyślną albo status wymaganego
// oraz walidację zakresu. Zmienne środowiska mają pierwszeństwo przed plikiem, a plik przed wartościami domyślnymi.
// Moduł nie zawiera adresów, nazw hostów ani ścieżek zależnych od serwera: wszystkie limity, czasy i porty mają
// wartości domyślne wyłącznie tutaj, a pozostałe moduły dostają je z obiektu konfiguracji.

import { readFileSync } from "node:fs";
import type { Level } from "./log.ts";

/** Nazwy usług zaplecza, do których brama trasuje żądania zgodnie z umową interfejsu. */
const SERVICE_NAMES = ["mcp", "components", "environments", "sessions", "runners", "channels", "marketplace"] as const;

/** Typ wylicza nazwę usługi zaplecza. */
type ServiceName = (typeof SERVICE_NAMES)[number];
/** Typ wylicza tryb rejestracji użytkowników: z zaproszenia, otwarta albo wyłączona. */
type RegistrationMode = "invite" | "open" | "closed";

/** Stała wylicza dopuszczalne tryby rejestracji użytkowników. */
const REGISTRATION_MODES: readonly RegistrationMode[] = ["invite", "open", "closed"];
/** Stała wylicza dopuszczalne poziomy dziennika. */
const LOG_LEVELS: readonly Level[] = ["debug", "info", "warn", "error"];
/** Stała zawiera przedrostek nazw wszystkich zmiennych środowiska bramy. */
const ENV_PREFIX = "DANACO_API_GATEWAY_";
/** Stała zawiera nazwę zmiennej środowiska ze ścieżką pliku konfiguracji JSON. */
const CONFIG_FILE_VARIABLE = "CONFIG";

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
  rotationMinSleepSeconds: number;
  balanceInflightWeight: number;
  mainSessionReserveThreshold: number;
  mainSessionReserveMaxShare: number;
  mainSessionIdleSeconds: number;
  mainSessionMaxPins: number;
  modelLimitsMaxPerAccount: number;
  responseHeadersAllowed: string[];
  requestTimeoutSeconds: number;
  streamIdleTimeoutSeconds: number;
  gatewayConcurrentRequests: number;
  queueMax: number;
  queueTimeoutSeconds: number;
  refreshMarginSeconds: number;
  tokenDefaultExpiresSeconds: number;
  errorReadLimitBytes: number;
  sessionScanBytes: number;
  usageScanLimitBytes: number;
  usageCacheSeconds: number;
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
    jsonBodyMaxBytes: number;
    idleTimeoutSeconds: number;
    hstsMaxAgeSeconds: number;
    healthcheckHost: string;
    healthcheckTimeoutSeconds: number;
  };
  database: { url: string; busyTimeoutSeconds: number };
  masterKey: Uint8Array;
  security: { passwordHashMemoryCost: number; passwordHashTimeCost: number };
  registration: {
    mode: RegistrationMode;
    defaultPlan: string;
    defaultPlanRequestsPerMinute: number;
    defaultPlanConcurrentRequests: number;
    inviteTtlSeconds: number;
    minPasswordLength: number;
  };
  tokens: {
    accessTtlSeconds: number;
    refreshTtlSeconds: number;
    deviceCodeTtlSeconds: number;
    deviceIntervalSeconds: number;
    webSessionTtlSeconds: number;
    cacheSeconds: number;
    cacheMaxEntries: number;
    touchIntervalSeconds: number;
    longLivedMaxDays: number;
    purgeGraceSeconds: number;
    devicePurgeGraceSeconds: number;
    formMaxAgeSeconds: number;
  };
  rateLimit: {
    unauthenticatedPerMinute: number;
    windowSeconds: number;
    maxTrackedKeys: number;
    loginFailuresMax: number;
    loginLockSeconds: number;
  };
  maintenance: { sweepIntervalSeconds: number; memorySweepIntervalSeconds: number; auditRetentionDays: number };
  ui: { usageTableRows: number; auditPageSize: number; auditCliLimit: number };
  provider: ProviderConfig;
  models: ModelInfo[];
  modelCreatedAt: string;
  backends: Partial<Record<ServiceName, BackendConfig>>;
  logLevel: Level;
}

/** Wyjątek zgłaszany, gdy konfiguracja jest niepoprawna; komunikat wylicza wszystkie wykryte błędy. */
class ConfigError extends Error {
  /** Konstruktor składa komunikat ze wszystkich wykrytych problemów konfiguracji. */
  constructor(problems: string[]) {
    super(`Konfiguracja bramy jest niepoprawna: ${problems.join("; ")}`);
    this.name = "ConfigError";
  }
}

/** Typ opisuje źródło zmiennych środowiska: nazwa zmiennej i jej wartość albo brak wartości. */
type Env = Readonly<Record<string, string | undefined>>;

/** Typ wylicza rodzaje ustawień opisanych w module. */
type SettingKind = "text" | "number" | "boolean" | "list" | "map" | "choice" | "secret";

/** Interfejs opisuje jedno ustawienie: zmienną środowiska, klucz pliku, typ, wartość domyślną i status wymaganego. */
interface SettingDeclaration {
  variable: string;
  key: string;
  kind: SettingKind;
  required: boolean;
  fallback: string;
}

/** Funkcja zwraca źródło zmiennych środowiska procesu; to jedyne miejsce kodu, które sięga do środowiska procesu. */
function processEnvironment(): Env {
  return process.env;
}

/** Klasa czyta pojedyncze ustawienia z pliku i ze środowiska, zbiera błędy walidacji i zapisuje opis każdego ustawienia. */
class Reader {
  readonly problems: string[] = [];
  readonly declarations: SettingDeclaration[] = [];
  readonly #env: Env;
  readonly #file: Record<string, unknown>;

  /** Konstruktor zapamiętuje źródło zmiennych środowiska i zawartość pliku konfiguracji. */
  constructor(env: Env, file: Record<string, unknown>) {
    this.#env = env;
    this.#file = file;
  }

  /** Metoda zapisuje opis ustawienia, aby test mógł porównać go z plikiem `.env.example` i dokumentacją. */
  #declare(name: string, key: string, kind: SettingKind, required: boolean, fallback: unknown): void {
    this.declarations.push({ variable: ENV_PREFIX + name, key, kind, required, fallback: Array.isArray(fallback) ? fallback.join(",") : String(fallback) });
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

  /** Metoda czyta ustawienie tekstowe; brak wartości daje wartość domyślną. */
  text(name: string, path: string, fallback: string): string {
    this.#declare(name, path, "text", false, fallback);
    const fromEnv = this.env(name);
    if (fromEnv !== undefined) return fromEnv;
    const fromFile = this.fileValue(path);
    return typeof fromFile === "string" ? fromFile : fallback;
  }

  /** Metoda czyta ustawienie tekstowe wymagane; brak wartości jest błędem konfiguracji. */
  required(name: string, path: string, description: string): string {
    this.#declare(name, path, "secret", true, "");
    const fromEnv = this.env(name);
    const fromFile = this.fileValue(path);
    const value = fromEnv ?? (typeof fromFile === "string" ? fromFile : "");
    if (value === "") this.problems.push(`brak ${description}: ustaw ${ENV_PREFIX}${name} albo ${ENV_PREFIX}${name}_FILE`);
    return value;
  }

  /** Metoda czyta ustawienie z listy dozwolonych wartości; inna wartość jest błędem konfiguracji. */
  choice<T extends string>(name: string, path: string, fallback: T, allowed: readonly T[]): T {
    this.#declare(name, path, "choice", false, fallback);
    const value = this.text(name, path, fallback);
    this.declarations.pop();
    if (!allowed.includes(value as T)) {
      this.problems.push(`wartość ${ENV_PREFIX}${name} musi być jedną z: ${allowed.join(", ")}`);
      return fallback;
    }
    return value as T;
  }

  /** Metoda czyta liczbę z zakresu `min`–`max`; liczba spoza zakresu albo nie-liczba jest błędem konfiguracji. */
  number(name: string, path: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
    this.#declare(name, path, "number", false, fallback);
    const fromEnv = this.env(name);
    const raw = fromEnv !== undefined ? fromEnv : this.fileValue(path);
    if (raw === undefined) return fallback;
    const value = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(value) || value < min || value > max) {
      this.problems.push(`wartość ${ENV_PREFIX}${name} (${path}) musi być liczbą z zakresu od ${min} do ${max}`);
      return fallback;
    }
    return value;
  }

  /** Metoda czyta wartość logiczną zapisaną jako `1`, `true`, `yes`, `on` albo `0`, `false`, `no`, `off`. */
  bool(name: string, path: string, fallback: boolean): boolean {
    this.#declare(name, path, "boolean", false, fallback);
    const fromEnv = this.env(name);
    const raw = fromEnv !== undefined ? fromEnv : this.fileValue(path);
    if (raw === undefined) return fallback;
    if (typeof raw === "boolean") return raw;
    const text = String(raw).toLowerCase();
    if (["1", "true", "yes", "on"].includes(text)) return true;
    if (["0", "false", "no", "off"].includes(text)) return false;
    this.problems.push(`wartość ${ENV_PREFIX}${name} (${path}) musi być wartością logiczną: true albo false`);
    return fallback;
  }

  /** Metoda czyta listę tekstów rozdzielonych przecinkami (środowisko) albo tablicę (plik). */
  list(name: string, path: string, fallback: string[]): string[] {
    this.#declare(name, path, "list", false, fallback);
    const fromEnv = this.env(name);
    if (fromEnv !== undefined)
      return fromEnv
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "");
    const raw = this.fileValue(path);
    return Array.isArray(raw) ? raw.map(String) : fallback;
  }

  /** Metoda czyta mapę tekst-tekst z obiektu JSON zapisanego w zmiennej albo z pliku; klucze są zapisywane małymi literami. */
  record(name: string, path: string): Record<string, string> {
    this.#declare(name, path, "map", false, "");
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

/** Funkcja wczytuje plik konfiguracji JSON wskazany zmienną `CONFIG`; błąd odczytu dopisuje do listy problemów. */
function loadConfigFile(env: Env, problems: string[]): Record<string, unknown> {
  const filePath = env[ENV_PREFIX + CONFIG_FILE_VARIABLE];
  if (!filePath) return {};
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch (error) {
    problems.push(`nie można wczytać pliku konfiguracji ${filePath}: ${(error as Error).message}`);
    return {};
  }
}

/** Funkcja czyta ustawienia usług zaplecza: adres, klucz usługi i limit czasu każdej skonfigurowanej usługi. */
function readBackends(r: Reader): Partial<Record<ServiceName, BackendConfig>> {
  const backends: Partial<Record<ServiceName, BackendConfig>> = {};
  for (const service of SERVICE_NAMES) {
    const upper = service.toUpperCase();
    const url = r.text(`BACKEND_${upper}_URL`, `backends.${service}.url`, "");
    const key = r.text(`BACKEND_${upper}_KEY`, `backends.${service}.key`, "");
    const timeoutSeconds = r.number(`BACKEND_${upper}_TIMEOUT_SECONDS`, `backends.${service}.timeout_seconds`, 300, 1, 86400);
    if (url === "") continue;
    try {
      new URL(url);
    } catch {
      r.problems.push(`adres zaplecza ${service} nie jest poprawnym adresem URL`);
      continue;
    }
    backends[service] = { url: trimUrl(url), key, timeoutSeconds };
  }
  return backends;
}

/** Funkcja czyta listę modeli udostępnianych przez punkt `GET /v1/models` ze zmiennej albo z pliku. */
function readModels(r: Reader): ModelInfo[] {
  const modelIds = r.list("MODELS", "models.ids", []);
  const fileModels = r.fileValue("models.list");
  const models: ModelInfo[] = modelIds.map((id) => ({ id, displayName: id }));
  if (models.length === 0 && Array.isArray(fileModels))
    for (const entry of fileModels as Array<Record<string, unknown>>) {
      const id = typeof entry === "string" ? entry : String(entry["id"] ?? "");
      if (id) models.push({ id, displayName: typeof entry === "object" ? String(entry["display_name"] ?? id) : id });
    }
  return models;
}

/** Funkcja czyta ustawienia dostawcy modeli: adresy, nagłówki, rotację kont, limity czasu i rozmiary buforów. */
function readProvider(r: Reader): ProviderConfig {
  return {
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
    rotationMinSleepSeconds: r.number("ROTATION_MIN_SLEEP_SECONDS", "provider.rotation_min_sleep_seconds", 0.05, 0),
    balanceInflightWeight: r.number("BALANCE_INFLIGHT_WEIGHT", "provider.balance_inflight_weight", 0.01, 0),
    mainSessionReserveThreshold: r.number("MAIN_SESSION_RESERVE_THRESHOLD", "provider.main_session_reserve_threshold", 0.9, 0, 1),
    mainSessionReserveMaxShare: r.number("MAIN_SESSION_RESERVE_MAX_SHARE", "provider.main_session_reserve_max_share", 0.5, 0, 1),
    mainSessionIdleSeconds: r.number("MAIN_SESSION_IDLE_SECONDS", "provider.main_session_idle_seconds", 3600, 1),
    mainSessionMaxPins: r.number("MAIN_SESSION_MAX_PINS", "provider.main_session_max_pins", 10000, 1),
    modelLimitsMaxPerAccount: r.number("MODEL_LIMITS_MAX_PER_ACCOUNT", "provider.model_limits_max_per_account", 64, 1),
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
    streamIdleTimeoutSeconds: r.number("PROVIDER_STREAM_IDLE_TIMEOUT_SECONDS", "provider.stream_idle_timeout_seconds", 600, 1),
    gatewayConcurrentRequests: r.number("GATEWAY_CONCURRENT_REQUESTS", "provider.gateway_concurrent_requests", 4000, 1),
    queueMax: r.number("CLIENT_QUEUE_MAX", "provider.client_queue_max", 1000, 0),
    queueTimeoutSeconds: r.number("CLIENT_QUEUE_TIMEOUT_SECONDS", "provider.client_queue_timeout_seconds", 30, 0),
    refreshMarginSeconds: r.number("PROVIDER_REFRESH_MARGIN_SECONDS", "provider.refresh_margin_seconds", 300, 0),
    tokenDefaultExpiresSeconds: r.number("PROVIDER_TOKEN_DEFAULT_EXPIRES_SECONDS", "provider.token_default_expires_seconds", 3600, 1),
    errorReadLimitBytes: r.number("PROVIDER_ERROR_READ_LIMIT_BYTES", "provider.error_read_limit_bytes", 4096, 1),
    sessionScanBytes: r.number("SESSION_SCAN_BYTES", "provider.session_scan_bytes", 8192, 1),
    usageScanLimitBytes: r.number("USAGE_SCAN_LIMIT_BYTES", "provider.usage_scan_limit_bytes", 1048576, 1),
    usageCacheSeconds: r.number("USAGE_CACHE_SECONDS", "provider.usage_cache_seconds", 10, 0),
  };
}

/** Funkcja czyta ustawienia serwera HTTP: nasłuch, adres publiczny, TLS i limity treści żądań. */
function readServer(r: Reader): GatewayConfig["server"] {
  return {
    host: r.text("HOST", "server.host", "0.0.0.0"),
    port: r.number("PORT", "server.port", 8080, 0, 65535),
    publicUrl: trimUrl(r.text("PUBLIC_URL", "server.public_url", "")),
    trustProxyHeaders: r.bool("TRUST_PROXY_HEADERS", "server.trust_proxy_headers", false),
    tlsCertFile: r.text("TLS_CERT_FILE", "server.tls_cert_file", ""),
    tlsKeyFile: r.text("TLS_KEY_FILE", "server.tls_key_file", ""),
    maxBodyBytes: r.number("MAX_BODY_BYTES", "server.max_body_bytes", 64 * 1024 * 1024, 1024),
    jsonBodyMaxBytes: r.number("JSON_BODY_MAX_BYTES", "server.json_body_max_bytes", 65536, 1024),
    idleTimeoutSeconds: r.number("IDLE_TIMEOUT_SECONDS", "server.idle_timeout_seconds", 255, 1, 255),
    hstsMaxAgeSeconds: r.number("HSTS_MAX_AGE_SECONDS", "server.hsts_max_age_seconds", 31536000, 0),
    healthcheckHost: r.text("HEALTHCHECK_HOST", "server.healthcheck_host", "127.0.0.1"),
    healthcheckTimeoutSeconds: r.number("HEALTHCHECK_TIMEOUT_SECONDS", "server.healthcheck_timeout_seconds", 4, 1),
  };
}

/** Funkcja czyta ustawienia tokenów, sesji przeglądarkowych i kodów urządzeń. */
function readTokens(r: Reader): GatewayConfig["tokens"] {
  return {
    accessTtlSeconds: r.number("ACCESS_TOKEN_TTL_SECONDS", "tokens.access_ttl_seconds", 3600, 30),
    refreshTtlSeconds: r.number("REFRESH_TOKEN_TTL_SECONDS", "tokens.refresh_ttl_seconds", 30 * 86400, 60),
    deviceCodeTtlSeconds: r.number("DEVICE_CODE_TTL_SECONDS", "tokens.device_code_ttl_seconds", 600, 30),
    deviceIntervalSeconds: r.number("DEVICE_INTERVAL_SECONDS", "tokens.device_interval_seconds", 5, 1),
    webSessionTtlSeconds: r.number("WEB_SESSION_TTL_SECONDS", "tokens.web_session_ttl_seconds", 12 * 3600, 60),
    cacheSeconds: r.number("TOKEN_CACHE_SECONDS", "tokens.cache_seconds", 15, 0),
    cacheMaxEntries: r.number("TOKEN_CACHE_MAX_ENTRIES", "tokens.cache_max_entries", 10000, 1),
    touchIntervalSeconds: r.number("TOKEN_TOUCH_INTERVAL_SECONDS", "tokens.touch_interval_seconds", 60, 0),
    longLivedMaxDays: r.number("LONG_LIVED_TOKEN_MAX_DAYS", "tokens.long_lived_max_days", 3650, 1),
    purgeGraceSeconds: r.number("TOKEN_PURGE_GRACE_SECONDS", "tokens.purge_grace_seconds", 86400, 0),
    devicePurgeGraceSeconds: r.number("DEVICE_CODE_PURGE_GRACE_SECONDS", "tokens.device_code_purge_grace_seconds", 3600, 0),
    formMaxAgeSeconds: r.number("FORM_MAX_AGE_SECONDS", "tokens.form_max_age_seconds", 7200, 60),
  };
}

/** Funkcja czyta ustawienia ograniczania częstotliwości żądań nieuwierzytelnionych i prób logowania. */
function readRateLimit(r: Reader): GatewayConfig["rateLimit"] {
  return {
    unauthenticatedPerMinute: r.number("UNAUTHENTICATED_PER_MINUTE", "rate_limit.unauthenticated_per_minute", 30, 1),
    windowSeconds: r.number("RATE_WINDOW_SECONDS", "rate_limit.window_seconds", 60, 1),
    maxTrackedKeys: r.number("RATE_MAX_TRACKED_KEYS", "rate_limit.max_tracked_keys", 50000, 1),
    loginFailuresMax: r.number("LOGIN_FAILURES_MAX", "rate_limit.login_failures_max", 8, 1),
    loginLockSeconds: r.number("LOGIN_LOCK_SECONDS", "rate_limit.login_lock_seconds", 900, 1),
  };
}

/** Funkcja czyta ustawienia rejestracji użytkowników i planu domyślnego. */
function readRegistration(r: Reader): GatewayConfig["registration"] {
  return {
    mode: r.choice("REGISTRATION_MODE", "registration.mode", "invite", REGISTRATION_MODES),
    defaultPlan: r.text("DEFAULT_PLAN", "registration.default_plan", "standard"),
    defaultPlanRequestsPerMinute: r.number("DEFAULT_PLAN_REQUESTS_PER_MINUTE", "registration.default_plan_requests_per_minute", 120, 0),
    defaultPlanConcurrentRequests: r.number("DEFAULT_PLAN_CONCURRENT_REQUESTS", "registration.default_plan_concurrent_requests", 8, 1),
    inviteTtlSeconds: r.number("INVITE_TTL_SECONDS", "registration.invite_ttl_seconds", 7 * 86400, 60),
    minPasswordLength: r.number("MIN_PASSWORD_LENGTH", "registration.min_password_length", 12, 8),
  };
}

/** Funkcja czyta i sprawdza klucz główny; zwraca zera, gdy klucza brakuje albo jest niepoprawny, a problem trafia na listę. */
function readMasterKey(r: Reader): Uint8Array {
  const masterText = r.required("MASTER_KEY", "secrets.master_key", "klucza głównego (64 znaki szesnastkowe albo 32 bajty w base64)");
  if (masterText === "") return new Uint8Array(32);
  const decoded = decodeMasterKey(masterText);
  if (decoded) return decoded;
  r.problems.push("klucz główny musi mieć 32 bajty (64 znaki szesnastkowe albo base64)");
  return new Uint8Array(32);
}

/** Funkcja sprawdza zależności między ustawieniami: adres publiczny, para TLS i listy kodów stanu. */
function validate(config: GatewayConfig, r: Reader): void {
  if (config.server.publicUrl !== "") {
    try {
      new URL(config.server.publicUrl);
    } catch {
      r.problems.push("adres publiczny bramy nie jest poprawnym adresem URL");
    }
  }
  if ((config.server.tlsCertFile === "") !== (config.server.tlsKeyFile === "")) r.problems.push("certyfikat i klucz TLS muszą być podane razem");
  const provider = config.provider;
  if (provider.excludingStatusCodes.some((code) => !Number.isInteger(code)) || provider.replaceStatusCodes.some((code) => !Number.isInteger(code)))
    r.problems.push("listy kodów stanu muszą zawierać liczby całkowite");
  if (provider.unknownResetInitialSeconds > provider.unknownResetMaxSeconds) r.problems.push("początkowy czas blokady nie może przekraczać czasu maksymalnego");
}

/** Funkcja buduje konfigurację z gotowego czytnika; opis ustawień zostaje w czytniku. */
function buildConfig(r: Reader): GatewayConfig {
  const masterKey = readMasterKey(r);
  const registration = readRegistration(r);
  const logLevel = r.choice("LOG_LEVEL", "logging.level", "info", LOG_LEVELS);
  const config: GatewayConfig = {
    server: readServer(r),
    database: {
      url: r.text("DATABASE_URL", "database.url", "sqlite:./data/gateway.sqlite"),
      busyTimeoutSeconds: r.number("DATABASE_BUSY_TIMEOUT_SECONDS", "database.busy_timeout_seconds", 5, 0),
    },
    masterKey,
    security: {
      passwordHashMemoryCost: r.number("PASSWORD_HASH_MEMORY_COST", "security.password_hash_memory_cost", 19456, 8),
      passwordHashTimeCost: r.number("PASSWORD_HASH_TIME_COST", "security.password_hash_time_cost", 2, 1),
    },
    registration,
    tokens: readTokens(r),
    rateLimit: readRateLimit(r),
    maintenance: {
      sweepIntervalSeconds: r.number("SWEEP_INTERVAL_SECONDS", "maintenance.sweep_interval_seconds", 60, 1),
      memorySweepIntervalSeconds: r.number("MEMORY_SWEEP_INTERVAL_SECONDS", "maintenance.memory_sweep_interval_seconds", 60, 1),
      auditRetentionDays: r.number("AUDIT_RETENTION_DAYS", "maintenance.audit_retention_days", 365, 0, 36500),
    },
    ui: {
      usageTableRows: r.number("UI_USAGE_TABLE_ROWS", "ui.usage_table_rows", 500, 1),
      auditPageSize: r.number("UI_AUDIT_PAGE_SIZE", "ui.audit_page_size", 200, 1),
      auditCliLimit: r.number("CLI_AUDIT_LIMIT", "ui.cli_audit_limit", 50, 1),
    },
    provider: readProvider(r),
    models: readModels(r),
    modelCreatedAt: r.text("MODEL_CREATED_AT", "models.created_at", "2025-01-01T00:00:00Z"),
    backends: readBackends(r),
    logLevel,
  };
  validate(config, r);
  return config;
}

/** Funkcja wczytuje konfigurację ze źródła zmiennych oraz opcjonalnego pliku JSON wskazanego zmienną `CONFIG`; `overrides` zastępuje plik. */
function loadConfig(env: Env = processEnvironment(), overrides: Record<string, unknown> = {}): GatewayConfig {
  const problems: string[] = [];
  const file = Object.keys(overrides).length > 0 ? overrides : loadConfigFile(env, problems);
  const reader = new Reader(env, file);
  reader.problems.push(...problems);
  const config = buildConfig(reader);
  if (reader.problems.length > 0) throw new ConfigError(reader.problems);
  return config;
}

/** Funkcja zwraca opis wszystkich ustawień modułu (zmienna, klucz pliku, typ, wymagane, wartość domyślna) bez sięgania do środowiska procesu. */
function describeSettings(): SettingDeclaration[] {
  const reader = new Reader({}, {});
  buildConfig(reader);
  const seen = new Set<string>();
  const unique: SettingDeclaration[] = [];
  for (const item of reader.declarations) {
    if (seen.has(item.variable)) continue;
    seen.add(item.variable);
    unique.push(item);
  }
  return unique;
}

export { CONFIG_FILE_VARIABLE, ConfigError, ENV_PREFIX, SERVICE_NAMES, describeSettings, loadConfig, processEnvironment };
export type { BackendConfig, Env, GatewayConfig, ModelInfo, ProviderConfig, RegistrationMode, ServiceName, SettingDeclaration };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
