// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/log.ts
// Responsibility:   JSON event log that redacts secrets before writing.
// Dependencies:     none
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera dziennik zdarzeń bramy w formacie JSON, jeden wiersz na zdarzenie. Moduł usuwa
// sekrety z pól strukturalnych oraz z napisów przed zapisem, więc tokeny nie trafiają do dziennika.

/** Typ wylicza poziomy dziennika od najniższego do najwyższego. */
type Level = "debug" | "info" | "warn" | "error";

const LEVELS: Readonly<Record<Level, number>> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Wzorzec rozpoznaje nazwy pól, których wartości zawsze są zastępowane znacznikiem. */
const SECRET_KEY = /(token|secret|password|passwd|authorization|cookie|api[-_]?key|credential|code|csrf|totp|master)/i;

/** Wzorzec rozpoznaje napisy wyglądające jak tokeny bramy lub klucze dostawców. */
const SECRET_VALUE = /\b(dnc_[a-z]{1,3}_[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})/g;

const REDACTED = "[ukryto]";

/** Funkcja zastępuje w tekście fragmenty przypominające sekrety znacznikiem. */
function redactText(text: string): string {
  return text.replace(SECRET_VALUE, REDACTED);
}

/** Funkcja kopiuje wartość rekurencyjnie, ukrywając pola o nazwach sekretów i napisy przypominające sekrety. */
function redact(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object" || depth > 6) return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) result[key] = SECRET_KEY.test(key) ? REDACTED : redact(item, depth + 1);
  return result;
}

/** Interfejs opisuje dziennik używany przez wszystkie moduły bramy. */
interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

/** Funkcja tworzy dziennik zapisujący wiersze JSON przez podany odbiornik, domyślnie na standardowe wyjście. */
function createLogger(level: Level = "info", sink: (line: string) => void = (line) => console.log(line)): Logger {
  const threshold = LEVELS[level];
  /** Funkcja zapisuje zdarzenie jednego poziomu, jeżeli poziom nie jest niższy od progu dziennika. */
  const write = (at: Level, event: string, fields: Record<string, unknown> = {}): void => {
    if (LEVELS[at] < threshold) return;
    const entry = { ts: new Date().toISOString(), level: at, event, ...(redact(fields) as Record<string, unknown>) };
    sink(JSON.stringify(entry));
  };
  return {
    debug: (event, fields) => write("debug", event, fields),
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
  };
}

/** Funkcja tworzy dziennik, który nie zapisuje niczego; służy w testach. */
function silentLogger(): Logger {
  return createLogger("error", () => undefined);
}

export { createLogger, redact, redactText, silentLogger };
export type { Level, Logger };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
