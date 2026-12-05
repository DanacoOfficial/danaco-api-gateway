// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/crypto.ts
// Responsibility:   Secret box (AES-256-GCM), password hashing (Argon2id) and TOTP codes.
// Dependencies:     none
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł zawiera operacje kryptograficzne bramy: szyfrowanie sekretów w spoczynku algorytmem
// AES-256-GCM, skrót hasła algorytmem Argon2id oraz drugi składnik TOTP zgodny z RFC 6238.

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const SECRET_VERSION = "v1";

/** Klasa szyfruje i odszyfrowuje krótkie sekrety kluczem głównym bramy; wynik zawiera wektor początkowy i znacznik uwierzytelnienia. */
class SecretBox {
  readonly #key: Uint8Array;

  constructor(key: Uint8Array) {
    if (key.length !== 32) throw new Error("Klucz główny musi mieć 32 bajty");
    this.#key = key;
  }

  /** Metoda szyfruje tekst i zwraca napis w postaci `v1.<wektor>.<szyfrogram z znacznikiem>`. */
  seal(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final(), cipher.getAuthTag()]);
    return `${SECRET_VERSION}.${iv.toString("base64url")}.${body.toString("base64url")}`;
  }

  /** Metoda odszyfrowuje napis utworzony metodą `seal` i zgłasza błąd, gdy napis został zmieniony albo klucz jest inny. */
  open(sealed: string): string {
    const [version, ivText, bodyText] = sealed.split(".");
    if (version !== SECRET_VERSION || !ivText || !bodyText) throw new Error("Nieznany format zaszyfrowanego sekretu");
    const body = Buffer.from(bodyText, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", this.#key, Buffer.from(ivText, "base64url"));
    decipher.setAuthTag(body.subarray(body.length - 16));
    return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString("utf8");
  }
}

/** Funkcja tworzy skrót hasła algorytmem Argon2id wraz z solą i parametrami. */
async function hashPassword(password: string, cost: { passwordHashMemoryCost: number; passwordHashTimeCost: number }): Promise<string> {
  return Bun.password.hash(password, { algorithm: "argon2id", memoryCost: cost.passwordHashMemoryCost, timeCost: cost.passwordHashTimeCost });
}

/** Funkcja sprawdza hasło względem zapisanego skrótu i zwraca fałsz także dla uszkodzonego skrótu. */
async function verifyPassword(password: string, hash: string): Promise<boolean> {
  try {
    return await Bun.password.verify(password, hash);
  } catch {
    return false;
  }
}

/** Funkcja koduje bajty w alfabecie base32 bez dopełnienia. */
function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32[(value << (5 - bits)) & 31];
  return output;
}

/** Funkcja dekoduje tekst base32, pomijając spacje, myślniki i znaki dopełnienia. */
function base32Decode(text: string): Uint8Array {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of text.toUpperCase().replace(/[\s=-]/g, "")) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error("Niepoprawny znak w sekrecie base32");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

/** Funkcja generuje nowy sekret TOTP o długości 160 bitów w zapisie base32. */
function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** Funkcja oblicza sześciocyfrowy kod TOTP dla sekretu i numeru kroku trzydziestosekundowego. */
function totpCode(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 15;
  const binary =
    (((digest[offset] ?? 0) & 127) << 24) | (((digest[offset + 1] ?? 0) & 255) << 16) | (((digest[offset + 2] ?? 0) & 255) << 8) | ((digest[offset + 3] ?? 0) & 255);
  return String(binary % 1_000_000).padStart(6, "0");
}

/**
 * Funkcja sprawdza kod TOTP w oknie jednego kroku przed i po bieżącym. Funkcja zwraca numer kroku
 * pasującego kodu albo `undefined`; wywołujący odrzuca kroki nie większe od ostatnio użytego.
 */
function verifyTotp(secret: string, code: string, nowMs: number = Date.now()): number | undefined {
  const cleaned = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(cleaned)) return undefined;
  const current = Math.floor(nowMs / 30000);
  for (const step of [current, current - 1, current + 1]) if (totpCode(secret, step) === cleaned) return step;
  return undefined;
}

/** Funkcja buduje adres `otpauth` do zapisania sekretu w aplikacji uwierzytelniającej. */
function totpUri(secret: string, account: string, issuer: string): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export { SecretBox, base32Decode, base32Encode, generateTotpSecret, hashPassword, totpCode, totpUri, verifyPassword, verifyTotp };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
