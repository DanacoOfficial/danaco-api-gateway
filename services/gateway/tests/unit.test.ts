// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/tests/unit.test.ts
// Responsibility:   Unit tests of configuration, cryptography, log, exclusions, pool, limits, headers and usage.
// Dependencies:     ../src/auth.ts, ../src/config.ts, ../src/crypto.ts, ../src/db.ts, ../src/log.ts, ../src/models/account-limits.ts, ../src/models/exclusion.ts, ../src/models/headers.ts, ../src/models/limits.ts, ../src/models/pool.ts, ../src/models/request-info.ts, ../src/models/usage.ts, ../src/routes/backends.ts, ./helpers.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera testy jednostkowe modułów bez zależności od sieci: konfiguracji, kryptografii,
// dziennika, blokad kont dostawcy, puli kont, limitów, nagłówków, aliasów modeli i odczytu zużycia.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../src/config.ts";
import { SecretBox, base32Decode, base32Encode, hashPassword, totpCode, verifyPassword, verifyTotp } from "../src/crypto.ts";
import { createLogger, redact } from "../src/log.ts";
import { evaluateResponse, utilization } from "../src/models/account-limits.ts";
import { exclusionFor, providerRejection } from "../src/models/exclusion.ts";
import { filterResponseHeaders, sanitizeRequestHeaders } from "../src/models/headers.ts";
import { ClientLimits, SlidingWindow } from "../src/models/limits.ts";
import { AccountPool, requestSession } from "../src/models/pool.ts";
import { aliasResponseStream, providerError, requestModel, rewriteModelInPlace } from "../src/models/request-info.ts";
import { UsageScanner, normalizeUsage } from "../src/models/usage.ts";
import { normalizeUserCode } from "../src/auth.ts";
import { numberPlaceholders } from "../src/db.ts";
import { serviceFor } from "../src/routes/backends.ts";
import { MASTER_KEY, testConfig, testExclusionOptions, testPoolSettings } from "./helpers.ts";

const baseEnv = { DANACO_API_GATEWAY_MASTER_KEY: MASTER_KEY };

describe("konfiguracja", () => {
  test("wartości domyślne nie zawierają adresów serwera", () => {
    const config = loadConfig(baseEnv);
    expect(config.server.port).toBe(8080);
    expect(config.database.url).toBe("sqlite:./data/gateway.sqlite");
    expect(config.server.publicUrl).toBe("");
    expect(config.backends).toEqual({});
    expect(config.registration.mode).toBe("invite");
  });

  test("zmienne środowiska nadpisują plik, a plik wartości domyślne", () => {
    const config = loadConfig({ ...baseEnv, DANACO_API_GATEWAY_PORT: "9001" }, { server: { port: 1234, host: "127.0.0.1" }, backends: { mcp: { url: "http://mcp.example/", key: "k" } } });
    expect(config.server.port).toBe(9001);
    expect(config.server.host).toBe("127.0.0.1");
    expect(config.backends.mcp).toEqual({ url: "http://mcp.example", key: "k", timeoutSeconds: 300 });
  });

  test("zaplecza są wczytywane ze zmiennych środowiska", () => {
    const config = loadConfig({ ...baseEnv, DANACO_API_GATEWAY_BACKEND_SESSIONS_URL: "http://sessions.internal:7000", DANACO_API_GATEWAY_BACKEND_SESSIONS_KEY: "abc" });
    expect(config.backends.sessions?.url).toBe("http://sessions.internal:7000");
    expect(config.backends.mcp).toBeUndefined();
  });

  test("klucz główny i plik konfiguracji mogą pochodzić z plików wskazanych zmiennymi środowiska", () => {
    const dir = mkdtempSync(join(tmpdir(), "gateway-test-"));
    try {
      writeFileSync(join(dir, "klucz"), `${MASTER_KEY}\n`);
      writeFileSync(join(dir, "config.json"), JSON.stringify({ server: { port: 4321 }, registration: { mode: "open" }, models: { list: [{ id: "m1", display_name: "Model 1" }] } }));
      const config = loadConfig({ DANACO_API_GATEWAY_MASTER_KEY_FILE: join(dir, "klucz"), DANACO_API_GATEWAY_CONFIG: join(dir, "config.json") });
      expect(config.masterKey).toHaveLength(32);
      expect(config.server.port).toBe(4321);
      expect(config.registration.mode).toBe("open");
      expect(config.models).toEqual([{ id: "m1", displayName: "Model 1" }]);
      expect(() => loadConfig({ DANACO_API_GATEWAY_MASTER_KEY_FILE: join(dir, "brak") })).toThrow(ConfigError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("brak klucza głównego i błędne wartości są zgłaszane razem", () => {
    expect(() => loadConfig({ DANACO_API_GATEWAY_REGISTRATION_MODE: "zly" })).toThrow(ConfigError);
    try {
      loadConfig({ DANACO_API_GATEWAY_REGISTRATION_MODE: "zly", DANACO_API_GATEWAY_PORT: "abc" });
    } catch (error) {
      expect((error as Error).message).toContain("klucza głównego");
      expect((error as Error).message).toContain("REGISTRATION_MODE");
      expect((error as Error).message).toContain("PORT");
    }
  });
});

describe("kryptografia", () => {
  test("skrzynka sekretów szyfruje i wykrywa zmianę szyfrogramu", () => {
    const box = new SecretBox(new Uint8Array(32).fill(7));
    const sealed = box.seal("sekret-żółć");
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(sealed).not.toContain("sekret");
    expect(box.open(sealed)).toBe("sekret-żółć");
    const tampered = sealed.slice(0, -2) + (sealed.endsWith("AA") ? "BB" : "AA");
    expect(() => box.open(tampered)).toThrow();
    expect(() => new SecretBox(new Uint8Array(32).fill(8)).open(sealed)).toThrow();
  });

  test("hasło jest weryfikowane względem skrótu Argon2id", async () => {
    const hash = await hashPassword("tajne-hasło-123", testConfig().security);
    expect(hash.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword("tajne-hasło-123", hash)).toBe(true);
    expect(await verifyPassword("inne", hash)).toBe(false);
    expect(await verifyPassword("x", "to-nie-jest-skrót")).toBe(false);
  });

  test("TOTP zgadza się z wektorem testowym z RFC 6238 i obejmuje okno jednego kroku", () => {
    const secret = base32Encode(new TextEncoder().encode("12345678901234567890"));
    expect(secret).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(new TextDecoder().decode(base32Decode(secret))).toBe("12345678901234567890");
    expect(totpCode(secret, Math.floor(59 / 30))).toBe("287082");
    expect(verifyTotp(secret, "287082", 59_000)).toBe(1);
    expect(verifyTotp(secret, "287082", 59_000 + 30_000)).toBe(1);
    expect(verifyTotp(secret, "287082", 59_000 + 120_000)).toBeUndefined();
    expect(verifyTotp(secret, "abc", 59_000)).toBeUndefined();
  });
});

describe("dziennik", () => {
  test("sekrety są ukrywane w polach i w napisach", () => {
    const lines: string[] = [];
    const log = createLogger("debug", (line) => lines.push(line));
    log.info("zdarzenie", { access_token: "dnc_at_abcdefghijklmnop", note: "nagłówek Bearer abcdefghijklmnopqrstu oraz sk-ant-abcdefghijklmnopqrstuvwxyz", nested: { password: "x", ok: "tak" } });
    const text = lines.join("\n");
    expect(text).not.toContain("dnc_at_");
    expect(text).not.toContain("abcdefghijklmnopqrstu");
    expect(text).not.toContain("sk-ant-");
    expect(text).toContain('"ok":"tak"');
    expect(redact({ authorization: "Bearer x" })).toEqual({ authorization: "[ukryto]" });
  });

  test("poziom dziennika odfiltrowuje zdarzenia niższe", () => {
    const lines: string[] = [];
    const log = createLogger("warn", (line) => lines.push(line));
    log.info("a");
    log.warn("b");
    expect(lines).toHaveLength(1);
  });
});

describe("blokady kont dostawcy", () => {
  const now = 1_000_000;
  const excluding = testConfig().provider.excludingStatusCodes;

  test("kod 401 bez terminu blokuje konto bezterminowo jako replace", () => {
    const exclusion = exclusionFor(401, {}, now, "claude-x", 0, testExclusionOptions());
    expect(exclusion.kind).toBe("replace");
    expect(exclusion.until).toBe(Number.POSITIVE_INFINITY);
    expect(exclusion.model).toBe("");
  });

  test("odmowa na poziomie organizacji daje stan denied", () => {
    const exclusion = exclusionFor(403, {}, now, "claude-x", 0, testExclusionOptions({ errorType: "permission_error", errorMessage: "Your organization has been disabled" }));
    expect(exclusion.kind).toBe("denied");
  });

  test("429 z oknem 5h blokuje całe konto do terminu odnowienia", () => {
    const reset = now + 1800;
    const headers = { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": String(reset), "anthropic-ratelimit-unified-5h-utilization": "1.0" };
    const exclusion = exclusionFor(429, headers, now, "claude-x", 0, testExclusionOptions());
    expect(exclusion.kind).toBe("limit");
    expect(exclusion.model).toBe("");
    expect(exclusion.until).toBe(reset);
    expect(exclusion.window).toBe("5h");
  });

  test("429 bez terminu daje blokadę nieznaną z podwajanym okresem", () => {
    expect(exclusionFor(429, {}, now, "m", 0, testExclusionOptions()).until).toBe(now + 60);
    expect(exclusionFor(429, {}, now, "m", 2, testExclusionOptions()).until).toBe(now + 240);
    expect(exclusionFor(429, {}, now, "m", 20, testExclusionOptions({ unknownMaxSeconds: 600 })).until).toBe(now + 600);
  });

  test("nagłówek retry-after wyznacza termin blokady modelu", () => {
    const exclusion = exclusionFor(429, { "retry-after": "120" }, now, "claude-x", 0, testExclusionOptions());
    expect(exclusion.until).toBe(now + 120);
    expect(exclusion.model).toBe("claude-x");
  });

  test("odrzucenie z konta jest rozpoznawane po kodzie i po nagłówku statusu", () => {
    expect(providerRejection(429, {}, excluding)).toBe(true);
    expect(providerRejection(500, {}, excluding)).toBe(false);
    expect(providerRejection(400, { "anthropic-ratelimit-unified-status": "rejected" }, excluding)).toBe(true);
    expect(providerRejection(200, { "anthropic-ratelimit-unified-status": "rejected" }, excluding)).toBe(false);
  });

  test("stan limitów konta liczy zużycie z okien i zeruje okno po odnowieniu", () => {
    const entry = evaluateResponse(200, { "anthropic-ratelimit-unified-5h-utilization": "0.4", "anthropic-ratelimit-unified-5h-reset": String(now + 100), "anthropic-ratelimit-unified-7d-utilization": "0.2", "anthropic-ratelimit-unified-7d-reset": String(now - 5) }, now);
    expect(entry.state).toBe("ok");
    expect(utilization(entry, now)).toBe(0.4);
    expect(utilization(entry, now + 200)).toBe(0);
  });
});

describe("pula kont", () => {
  /** Funkcja buduje pulę kont z ręcznym zegarem. */
  function pool(names: string[]): { pool: AccountPool; clock: { now: number } } {
    const clock = { now: 1000 };
    return { pool: new AccountPool({ accounts: () => names, clock: () => clock.now }, testPoolSettings()), clock };
  }

  test("pula wybiera konto o najmniejszym zużyciu i pomija zablokowane", () => {
    const { pool: p } = pool(["account-1", "account-2", "account-3"]);
    expect(p.pick("background", undefined, "m", { "account-1": 0.7, "account-2": 0.2, "account-3": 0.5 })).toBe("account-2");
    p.reject("account-2", 401, {}, "m");
    expect(p.pick("background", undefined, "m", { "account-1": 0.7, "account-3": 0.5 })).toBe("account-3");
    expect(p.excluded("account-2", "m")).toBe(true);
  });

  test("blokada terminowa wygasa, a blokada replace wymaga zdjęcia", () => {
    const { pool: p, clock } = pool(["a", "b"]);
    p.reject("a", 429, { "retry-after": "30" }, "m");
    p.reject("b", 401, {}, "m");
    expect(p.order("main", undefined, "m")).toEqual([]);
    expect(p.nextReturn("m")).toBe(1030);
    clock.now = 1031;
    expect(p.order("main", undefined, "m")).toEqual(["a"]);
    p.clear("b");
    expect(p.order("main", undefined, "m").sort()).toEqual(["a", "b"]);
  });

  test("sesja główna zachowuje przypisane konto", () => {
    const { pool: p } = pool(["a", "b"]);
    const first = p.pick("main", "sesja-12345678", "m", { a: 0.1, b: 0.1 });
    p.accepted(first as string, "main", "sesja-12345678");
    expect(p.pick("main", "sesja-12345678", "m", { a: 0.9, b: 0.1 })).toBe(first);
  });

  test("żądania w toku obniżają wybór konta", () => {
    const { pool: p } = pool(["a", "b"]);
    p.acquire("a");
    p.acquire("a");
    expect(p.pick("background", undefined, "m")).toBe("b");
    p.release("a");
    p.release("a");
  });

  test("identyfikator sesji pochodzi z nagłówka albo z treści", () => {
    const scan = testPoolSettings().sessionScanBytes;
    expect(requestSession({ "x-danaco-session-id": "abcdefgh-1234" }, undefined, scan)).toBe("abcdefgh-1234");
    expect(requestSession({}, new TextEncoder().encode('{"metadata":{"user_id":"user_x_session_0123abcd-4567"}}'), scan)).toBe("0123abcd-4567");
    expect(requestSession({ "x-danaco-session-id": "!!" }, undefined, scan)).toBeUndefined();
  });
});

describe("limity żądań", () => {
  const windowSeconds = testConfig().rateLimit.windowSeconds;

  test("okno minutowe odrzuca nadmiar z czasem ponowienia", async () => {
    let now = 0;
    const limits = new ClientLimits({ perMinute: 2, concurrent: 10, windowSeconds: windowSeconds, clock: () => now });
    expect((await limits.enter("u")).admitted).toBe(true);
    expect((await limits.enter("u")).admitted).toBe(true);
    const denied = await limits.enter("u");
    expect(denied.admitted).toBe(false);
    expect(denied.retryAfterSeconds).toBeGreaterThan(0);
    now = windowSeconds + 1;
    expect((await limits.enter("u")).admitted).toBe(true);
  });

  test("limit równoległości kolejkuje i zwalnia oczekujących w kolejności", async () => {
    const limits = new ClientLimits({ perMinute: 100, concurrent: 1, windowSeconds, queueMax: 5, queueTimeoutSeconds: 5 });
    expect((await limits.enter("u")).admitted).toBe(true);
    const waiting = limits.enter("u");
    expect(limits.state().queued).toBe(1);
    limits.leave("u");
    expect((await waiting).admitted).toBe(true);
    limits.leave("u");
    expect(limits.state()).toEqual({ inflight: 0, queued: 0 });
  });

  test("pełna kolejka odrzuca żądanie, a limity planu zastępują domyślne", async () => {
    const limits = new ClientLimits({ perMinute: 100, concurrent: 1, windowSeconds, queueMax: 0, queueTimeoutSeconds: 0 });
    expect((await limits.enter("u", [100, 1])).admitted).toBe(true);
    expect((await limits.enter("u")).admitted).toBe(false);
    expect((await limits.enter("w", [100, 3])).admitted).toBe(true);
    expect((await limits.enter("w")).admitted).toBe(true);
  });

  test("okno przesuwne liczy zdarzenia dla klucza", () => {
    let now = 0;
    const window = new SlidingWindow(2, windowSeconds, () => now);
    expect(window.hit("ip")).toBe(0);
    expect(window.hit("ip")).toBe(0);
    expect(window.hit("ip")).toBeGreaterThan(0);
    expect(window.hit("inny")).toBe(0);
    now = windowSeconds + 1;
    expect(window.hit("ip")).toBe(0);
  });
});

describe("nagłówki i aliasy modeli", () => {
  test("nagłówki do dostawcy nie niosą uwierzytelnienia klienta ani nagłówków wewnętrznych", () => {
    const headers = new Headers({ authorization: "Bearer x", "x-api-key": "k", "x-danaco-role": "main", cookie: "a=b", connection: "x-custom", "x-custom": "1", accept: "application/json", "anthropic-beta": "tools" });
    const clean = sanitizeRequestHeaders(headers, { stripPrefixes: ["x-danaco-"], removed: [] });
    expect([...clean.keys()].sort()).toEqual(["accept", "anthropic-beta"]);
  });

  test("odpowiedź dla klienta zawiera tylko nagłówki z listy dozwolonej", () => {
    const headers = new Headers({ "content-type": "text/event-stream", "anthropic-organization-id": "org", "anthropic-ratelimit-unified-status": "x", "request-id": "r1", "set-cookie": "a=b" });
    expect([...filterResponseHeaders(headers, ["content-type", "request-id"]).keys()].sort()).toEqual(["content-type", "request-id"]);
  });

  test("alias zmienia wyłącznie pole model na najwyższym poziomie i zachowuje pozostałe bajty", () => {
    const body = new TextEncoder().encode('{ "messages": [{"role":"user","content":"{\\"model\\":\\"danaco-x\\"}"}],  "model" : "danaco-sonnet", "stream":true }');
    const rewritten = new TextDecoder().decode(rewriteModelInPlace(body, "danaco-", "claude-"));
    expect(rewritten).toBe('{ "messages": [{"role":"user","content":"{\\"model\\":\\"danaco-x\\"}"}],  "model" : "claude-sonnet", "stream":true }');
    expect(requestModel(body)).toBe("danaco-sonnet");
    const same = new TextEncoder().encode('{"model":"inny"}');
    expect(rewriteModelInPlace(same, "danaco-", "claude-")).toBe(same);
  });

  test("alias w odpowiedzi strumieniowej jest odwracany wierszami", async () => {
    const source = new ReadableStream<Uint8Array>({
      /** Metoda przekazuje strumieniowi dwa fragmenty tekstu rozdzielone w środku zdarzenia i zamyka strumień. */
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"message_start","message":{"model":"claude-so'));
        controller.enqueue(new TextEncoder().encode('nnet"}}\n\n'));
        controller.close();
      },
    });
    const text = await new Response(aliasResponseStream(source, "claude-", "danaco-", true)).text();
    expect(text).toContain('"model":"danaco-sonnet"');
  });

  test("błąd dostawcy jest ograniczany do drukowalnego ASCII", () => {
    expect(providerError('{"error":{"type":"permission_error","message":"Organization żółć disabled"}}')).toEqual(["permission_error", "Organization ???? disabled"]);
    expect(providerError("nie json")).toEqual(["", ""]);
  });
});

describe("zużycie", () => {
  const scanLimit = testConfig().provider.usageScanLimitBytes;

  test("zużycie jest odczytywane z odpowiedzi JSON", () => {
    const scanner = new UsageScanner("application/json", scanLimit);
    scanner.push(new TextEncoder().encode('{"usage":{"input_tokens":12,"output_tokens":3,"cache_read_input_tokens":4,"cache_creation":{"ephemeral_5m_input_tokens":1,"ephemeral_1h_input_tokens":2}}}'));
    expect(scanner.result()).toEqual({ input: 12, output: 3, cacheRead: 4, cacheCreation: 3 });
  });

  test("zużycie strumienia jest scalane z kolejnych zdarzeń także przy podziale w środku wiersza", () => {
    const scanner = new UsageScanner("text/event-stream", scanLimit);
    const text = 'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":9}}\n\n';
    const bytes = new TextEncoder().encode(text);
    scanner.push(bytes.slice(0, 30));
    scanner.push(bytes.slice(30));
    expect(scanner.result()).toEqual({ input: 5, output: 9 });
    expect(new UsageScanner("application/json", scanLimit).result()).toBeUndefined();
    expect(normalizeUsage({ input_tokens: -1, output_tokens: "x" })).toEqual({});
  });
});

describe("pozostałe", () => {
  test("kod użytkownika jest normalizowany do postaci z myślnikiem", () => {
    expect(normalizeUserCode("bcdf ghjk")).toBe("BCDF-GHJK");
    expect(normalizeUserCode("BCDF-GHJK")).toBe("BCDF-GHJK");
  });

  test("parametry zapytań dla PostgreSQL są numerowane", () => {
    expect(numberPlaceholders("SELECT * FROM t WHERE a = ? AND b = ?")).toBe("SELECT * FROM t WHERE a = $1 AND b = $2");
  });

  test("ścieżki są przypisywane do usług zaplecza na granicy segmentu", () => {
    expect(serviceFor("/v1/code/mcp")).toBe("mcp");
    expect(serviceFor("/v1/code/files/a/b")).toBe("mcp");
    expect(serviceFor("/v1/code/components/x")).toBe("components");
    expect(serviceFor("/v1/code/sessions")).toBe("sessions");
    expect(serviceFor("/v1/code/marketplace/search")).toBe("marketplace");
    expect(serviceFor("/v1/code/mcpx")).toBeUndefined();
    expect(serviceFor("/v1/code/unknown")).toBeUndefined();
  });
});

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
