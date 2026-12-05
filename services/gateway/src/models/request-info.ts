// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/models/request-info.ts
// Responsibility:   Reads request and error information and rewrites model names by alias.
// Dependencies:     none
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł odczytuje z treści żądania i odpowiedzi dane pomocnicze: nazwę modelu, opis błędu dostawcy
// oraz parametry strumieniowania. Moduł realizuje też aliasowanie nazw modeli, czyli zamianę
// przedrostka nazwy modelu w żądaniu do dostawcy i jego odwrócenie w odpowiedzi dla klienta.

/** Funkcja parsuje treść żądania jako JSON albo zwraca `undefined`. */
function parseBody(body: Uint8Array | string): unknown {
  try {
    const text = typeof body === "string" ? body : new TextDecoder("utf-8", { fatal: true }).decode(body);
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Funkcja rozstrzyga, czy wartość jest obiektem, a nie tablicą ani `null`. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Funkcja odczytuje nazwę modelu z pola `model` treści żądania; brak nazwy albo nazwa dłuższa niż 80 znaków daje wartość `-`. */
function requestModel(body: Uint8Array | string): string {
  const data = parseBody(body);
  const name = isRecord(data) ? data["model"] : undefined;
  return typeof name === "string" && Array.from(name).length <= 80 ? name : "-";
}

/** Funkcja rozstrzyga, czy treść żądania prosi o odpowiedź strumieniową. */
function requestStreams(body: Uint8Array | string): boolean {
  const data = parseBody(body);
  return isRecord(data) && data["stream"] === true;
}

/** Funkcja zamienia znaki spoza zakresu drukowalnego ASCII na znak zapytania. */
function cleanAscii(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += code >= 32 && code < 127 ? char : "?";
  }
  return out.trim();
}

/** Funkcja zwraca pierwsze `limit` znaków tekstu liczonych jako punkty kodowe. */
function firstPoints(text: string, limit: number): string {
  return Array.from(text).slice(0, limit).join("");
}

/** Funkcja zamienia wartość na tekst, a wartość niebędącą tekstem na tekst pusty. */
function plainText(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value);
}

/** Funkcja zwraca pola `error.type` (do 40 znaków) i `error.message` (do 200 znaków) w drukowalnym ASCII. */
function providerError(body: Uint8Array | string): [type: string, message: string] {
  const data = parseBody(body);
  if (!isRecord(data)) return ["", ""];
  const error = data["error"];
  if (!isRecord(error)) return ["", ""];
  return [cleanAscii(firstPoints(plainText(error["type"]), 40)), cleanAscii(firstPoints(plainText(error["message"]), 200))];
}

/** Funkcja zwraca indeks końca napisu JSON zaczynającego się w pozycji `start`. */
function stringEnd(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    const char = text[index];
    if (char === "\\") index += 2;
    else if (char === '"') return index + 1;
    else index += 1;
  }
  return -1;
}

/** Funkcja zwraca indeks pierwszego znaku niebędącego białym znakiem od pozycji `from`. */
function skipSpace(text: string, from: number): number {
  let index = from;
  while (index < text.length && " \t\n\r".includes(text[index] ?? "")) index += 1;
  return index;
}

/**
 * Funkcja zwraca treść żądania, w której zmieniono wyłącznie wartość pola `model` na najwyższym
 * poziomie: przedrostek klienta zostaje zamieniony na przedrostek dostawcy. Wszystkie pozostałe
 * bajty, ich kolejność i odstępy pozostają bez zmian. Treść bez takiego pola wraca niezmieniona.
 */
function rewriteModelInPlace(body: Uint8Array, clientPrefix: string, upstreamPrefix: string): Uint8Array {
  if (!clientPrefix) return body;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return body;
  }
  let depth = 0;
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") depth -= 1;
    else if (char === '"') {
      const end = stringEnd(text, index);
      if (end < 0) return body;
      const colon = skipSpace(text, end);
      if (depth === 1 && text[colon] === ":") {
        let key: unknown;
        try {
          key = JSON.parse(text.slice(index, end));
        } catch {
          return body;
        }
        if (key === "model") {
          const valueStart = skipSpace(text, colon + 1);
          if (text[valueStart] !== '"') return body;
          const valueEnd = stringEnd(text, valueStart);
          if (valueEnd < 0) return body;
          let model: unknown;
          try {
            model = JSON.parse(text.slice(valueStart, valueEnd));
          } catch {
            return body;
          }
          if (typeof model !== "string" || !model.startsWith(clientPrefix)) return body;
          const replaced = JSON.stringify(upstreamPrefix + model.slice(clientPrefix.length));
          return new TextEncoder().encode(text.slice(0, valueStart) + replaced + text.slice(valueEnd));
        }
      }
      index = end;
      continue;
    }
    index += 1;
  }
  return body;
}

/** Funkcja buduje wyrażenie regularne wyszukujące nazwy modeli z przedrostkiem dostawcy w odpowiedzi. */
function aliasResponsePattern(upstreamPrefix: string): RegExp {
  const prefix = Buffer.from(upstreamPrefix, "utf8")
    .toString("latin1")
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp('("(?:model|id)"[ \\t\\n\\r\\f\\v]*:[ \\t\\n\\r\\f\\v]*")' + prefix, "g");
}

/** Funkcja zamienia w odpowiedzi przedrostek nazw modeli dostawcy na przedrostek używany przez klienta. */
function aliasResponse(data: Uint8Array, pattern: RegExp, clientPrefix: string): Uint8Array {
  const replacement = Buffer.from(clientPrefix, "utf8").toString("latin1");
  const text = Buffer.from(data).toString("latin1");
  return Buffer.from(text.replace(pattern, (_match, head: string) => head + replacement), "latin1");
}

/** Funkcja odwraca alias nazwy modelu w treści odpowiedzi: strumień SSE jest przetwarzany wierszami, pozostałe odpowiedzi po zebraniu całej treści. */
function aliasResponseStream(body: ReadableStream<Uint8Array>, upstreamPrefix: string, clientPrefix: string, lineWise: boolean): ReadableStream<Uint8Array> {
  const pattern = aliasResponsePattern(upstreamPrefix);
  let carry = "";
  /** Funkcja zamienia fragment tekstu odpowiedzi, zachowując bajty bez zmian. */
  const convert = (text: string): Uint8Array => aliasResponse(Buffer.from(text, "latin1"), pattern, clientPrefix);
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      /** Metoda zamienia przedrostek nazw modeli w kolejnych fragmentach strumienia, zachowując niepełne wiersze do następnego fragmentu. */
      transform(chunk, controller) {
        carry += Buffer.from(chunk).toString("latin1");
        if (!lineWise) return;
        const cut = carry.lastIndexOf("\n");
        if (cut < 0) return;
        controller.enqueue(convert(carry.slice(0, cut + 1)));
        carry = carry.slice(cut + 1);
      },
      /** Metoda zamienia przedrostek w pozostałym niepełnym wierszu na końcu strumienia. */
      flush(controller) {
        if (carry) controller.enqueue(convert(carry));
      },
    }),
  );
}

export { aliasResponse, aliasResponsePattern, aliasResponseStream, providerError, requestModel, requestStreams, rewriteModelInPlace };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
