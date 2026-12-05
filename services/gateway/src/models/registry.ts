// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/models/registry.ts
// Responsibility:   Registry of provider accounts with sealed credentials and OAuth token refresh.
// Dependencies:     ../config.ts, ../crypto.ts, ../log.ts, ../store.ts, ../util.ts, ./exclusion.ts, ./pool.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
// Moduł prowadzi rejestr kont dostawcy modeli. Poświadczenia kont są przechowywane w bazie danych w
// postaci zaszyfrowanej kluczem głównym, a w pamięci istnieją tylko po odszyfrowaniu. Moduł odnawia
// tokeny OAuth przed upływem ważności, ustawia nagłówki uwierzytelnienia żądania do dostawcy oraz
// utrwala w bazie stan kont wymagających wymiany poświadczenia.

import type { ProviderConfig } from "../config.ts";
import { SecretBox } from "../crypto.ts";
import type { Logger } from "../log.ts";
import type { ProviderAccountRecord, Stores } from "../store.ts";
import { GatewayError, nowSeconds } from "../util.ts";
import type { ExclusionKind } from "./exclusion.ts";
import type { AccountPool } from "./pool.ts";

/** Typ wylicza rodzaj poświadczenia konta dostawcy. */
type AccountKind = ProviderAccountRecord["kind"];

/** Interfejs opisuje odszyfrowane poświadczenie konta dostawcy. */
interface Credential {
  apiKey?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
}

/** Interfejs opisuje widok konta w interfejsie administracyjnym; widok nie zawiera poświadczenia. */
interface ProviderAccountView extends ProviderAccountRecord {
  loaded: boolean;
  inflight: number;
  usage: { "5h": number | null; "7d": number | null };
}

/** Typ opisuje funkcję wykonującą żądanie sieciowe; testy podstawiają własną. */
type FetchFunction = (url: string, init: RequestInit) => Promise<Response>;

/** Klasa prowadzi rejestr kont dostawcy, ich poświadczenia i odnawianie tokenów. */
class ProviderRegistry {
  readonly #stores: Stores;
  readonly #box: SecretBox;
  readonly #pool: AccountPool;
  readonly #config: ProviderConfig;
  readonly #fetch: FetchFunction;
  readonly #log: Logger;
  readonly #credentials = new Map<string, Credential>();
  readonly #records = new Map<string, ProviderAccountRecord>();
  readonly #refreshing = new Map<string, Promise<void>>();

  constructor(options: { stores: Stores; box: SecretBox; pool: AccountPool; config: ProviderConfig; fetch: FetchFunction; log: Logger }) {
    this.#stores = options.stores;
    this.#box = options.box;
    this.#pool = options.pool;
    this.#config = options.config;
    this.#fetch = options.fetch;
    this.#log = options.log;
  }

  /** Metoda wczytuje konta z bazy danych, odszyfrowuje poświadczenia i odtwarza blokady kont wymagających wymiany. */
  async load(): Promise<void> {
    this.#credentials.clear();
    this.#records.clear();
    for (const record of await this.#stores.providers.list()) {
      this.#records.set(record.name, record);
      const sealed = await this.#stores.providers.credential(record.name);
      try {
        if (sealed) this.#credentials.set(record.name, JSON.parse(this.#box.open(sealed)) as Credential);
      } catch {
        this.#log.error("provider_credential_unreadable", { account: record.name });
      }
      if (record.status === "replace" || record.status === "denied") this.#pool.restore(record.name, Number.POSITIVE_INFINITY, record.status);
    }
  }

  /** Metoda zwraca nazwy kont, które można wykorzystać: aktywne i z odczytanym poświadczeniem. */
  usableNames(): string[] {
    return [...this.#records.values()].filter((record) => record.status !== "disabled" && this.#credentials.has(record.name)).map((record) => record.name);
  }

  /** Metoda dodaje albo zastępuje konto; zastąpienie poświadczenia zdejmuje blokady konta. */
  async add(input: { name: string; kind: AccountKind; label?: string; credential: Credential }): Promise<void> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(input.name)) throw new GatewayError(400, "invalid_account_name", "Nazwa konta może zawierać litery, cyfry, kropki, myślniki i podkreślenia");
    const credential = input.credential;
    if (input.kind === "apiKey" && !credential.apiKey) throw new GatewayError(400, "invalid_credential", "Konto typu apiKey wymaga klucza");
    if (input.kind === "token" && !credential.accessToken) throw new GatewayError(400, "invalid_credential", "Konto typu token wymaga tokenu dostępu");
    if (input.kind === "oauth" && (!credential.accessToken || !credential.refreshToken)) throw new GatewayError(400, "invalid_credential", "Konto typu oauth wymaga tokenu dostępu i tokenu odnowienia");
    await this.#stores.providers.save({ name: input.name, kind: input.kind, label: input.label ?? "", sealedCredential: this.#box.seal(JSON.stringify(credential)), expiresAt: credential.expiresAt ?? 0 });
    this.#pool.clear(input.name);
    await this.load();
  }

  /** Metoda usuwa konto z rejestru i z puli. */
  async remove(name: string): Promise<void> {
    if (!(await this.#stores.providers.remove(name))) throw new GatewayError(404, "unknown_account", `Nie znaleziono konta dostawcy ${name}`);
    this.#pool.clear(name);
    await this.load();
  }

  /** Metoda wyłącza albo włącza konto; włączenie zdejmuje blokady z puli. */
  async setDisabled(name: string, disabled: boolean): Promise<void> {
    if (!(await this.#stores.providers.setStatus(name, disabled ? "disabled" : "active"))) throw new GatewayError(404, "unknown_account", `Nie znaleziono konta dostawcy ${name}`);
    if (!disabled) this.#pool.clear(name);
    await this.load();
  }

  /** Metoda zdejmuje blokady konta w puli i przywraca status aktywny. */
  async clearExclusions(name: string): Promise<void> {
    if (!this.#records.has(name)) throw new GatewayError(404, "unknown_account", `Nie znaleziono konta dostawcy ${name}`);
    this.#pool.clear(name);
    if (this.#records.get(name)?.status !== "disabled") await this.#stores.providers.setStatus(name, "active");
    await this.load();
  }

  /** Metoda zapisuje w bazie trwały stan konta po blokadzie wymagającej wymiany poświadczenia. */
  async persistExclusion(name: string, kind: ExclusionKind): Promise<void> {
    if (kind !== "replace" && kind !== "denied") return;
    await this.#stores.providers.setStatus(name, kind);
    const record = this.#records.get(name);
    if (record) this.#records.set(name, { ...record, status: kind });
  }

  /** Metoda wymusza odnowienie tokenu OAuth przy następnym użyciu konta, na przykład po odpowiedzi 401. */
  invalidate(name: string): void {
    const credential = this.#credentials.get(name);
    if (credential?.refreshToken) this.#credentials.set(name, { ...credential, expiresAt: 1 });
  }

  /** Metoda rozstrzyga, czy po odpowiedzi 401 można ponowić żądanie na tym samym koncie po odnowieniu tokenu. */
  canRefresh(name: string): boolean {
    const credential = this.#credentials.get(name);
    return this.#records.get(name)?.kind === "oauth" && Boolean(credential?.refreshToken) && this.#config.oauthTokenUrl !== "";
  }

  /** Metoda odnawia token OAuth konta w usłudze dostawcy i zapisuje nowe poświadczenie. */
  async #refresh(name: string): Promise<void> {
    const credential = this.#credentials.get(name);
    if (!credential?.refreshToken || this.#config.oauthTokenUrl === "") return;
    const response = await this.#fetch(this.#config.oauthTokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token: credential.refreshToken, client_id: this.#config.oauthClientId }),
    });
    if (!response.ok) {
      this.#log.warn("provider_refresh_failed", { account: name, status: response.status });
      throw new GatewayError(502, "provider_refresh_failed", `Odnowienie tokenu konta ${name} nie powiodło się`);
    }
    const body = (await response.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!body.access_token) throw new GatewayError(502, "provider_refresh_failed", `Odpowiedź odnowienia konta ${name} nie zawiera tokenu`);
    const next: Credential = {
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? credential.refreshToken,
      expiresAt: nowSeconds() + (body.expires_in ?? this.#config.tokenDefaultExpiresSeconds),
    };
    this.#credentials.set(name, next);
    await this.#stores.providers.updateCredential(name, this.#box.seal(JSON.stringify(next)), next.expiresAt ?? 0);
    this.#log.info("provider_token_refreshed", { account: name });
  }

  /** Metoda ustawia w nagłówkach żądania uwierzytelnienie wybranego konta, odnawiając token OAuth, gdy zbliża się koniec ważności. */
  async applyAuth(name: string, headers: Headers): Promise<boolean> {
    let credential = this.#credentials.get(name);
    if (!credential) return false;
    const kind = this.#records.get(name)?.kind;
    headers.delete("authorization");
    headers.delete("x-api-key");
    if (kind === "apiKey") {
      headers.set("x-api-key", credential.apiKey ?? "");
      return true;
    }
    if (kind === "oauth" && credential.refreshToken && (credential.expiresAt ?? 0) - this.#config.refreshMarginSeconds <= nowSeconds()) {
      let pending = this.#refreshing.get(name);
      if (!pending) {
        pending = this.#refresh(name).finally(() => this.#refreshing.delete(name));
        this.#refreshing.set(name, pending);
      }
      await pending;
      credential = this.#credentials.get(name) ?? credential;
    }
    headers.set("authorization", `Bearer ${credential.accessToken ?? ""}`);
    for (const [key, value] of Object.entries(this.#config.tokenExtraHeaders)) headers.set(key, value);
    return true;
  }

  /** Metoda zwraca widoki kont na potrzeby interfejsu administracyjnego. */
  view(usage: (name: string) => { "5h": number | null; "7d": number | null }): ProviderAccountView[] {
    const snapshot = this.#pool.snapshot();
    return [...this.#records.values()].map((record) => ({ ...record, loaded: this.#credentials.has(record.name), inflight: snapshot.inflight[record.name] ?? 0, usage: usage(record.name) }));
  }
}

export { ProviderRegistry };
export type { Credential, FetchFunction, ProviderAccountView };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
