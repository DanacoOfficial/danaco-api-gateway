// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
// Moduł składa wszystkie usługi bramy w jeden kontekst współdzielony przez warstwę HTTP, polecenia
// administracyjne i testy. Moduł otwiera bazę danych, stosuje migracje, zakłada domyślny plan oraz
// wczytuje konta dostawców do puli.

import { AuthService } from "./auth.ts";
import type { GatewayConfig } from "./config.ts";
import { SecretBox } from "./crypto.ts";
import { migrate, openDatabase } from "./db.ts";
import type { Db } from "./db.ts";
import { createLogger } from "./log.ts";
import type { Logger } from "./log.ts";
import { AccountLimitsState } from "./models/account-limits.ts";
import { ModelBroker } from "./models/broker.ts";
import { ClientLimits, SlidingWindow } from "./models/limits.ts";
import { AccountPool } from "./models/pool.ts";
import { ProviderRegistry } from "./models/registry.ts";
import type { FetchFunction } from "./models/registry.ts";
import { UsageMeter } from "./models/usage.ts";
import { createStores } from "./store.ts";
import type { Stores } from "./store.ts";

/** Interfejs zawiera wszystkie usługi bramy zbudowane na jednej konfiguracji i jednym połączeniu z bazą danych. */
interface AppContext {
  config: GatewayConfig;
  log: Logger;
  db: Db;
  stores: Stores;
  box: SecretBox;
  auth: AuthService;
  pool: AccountPool;
  providerLimits: AccountLimitsState;
  registry: ProviderRegistry;
  meter: UsageMeter;
  broker: ModelBroker;
  clientLimits: ClientLimits;
  anonymousLimiter: SlidingWindow;
  backendFetch: FetchFunction;
  close(): Promise<void>;
}

/** Interfejs zawiera opcje podstawiane w testach: dziennik, funkcję sieciową dostawcy i zaplecza oraz gotowe połączenie z bazą. */
interface ContextOptions {
  log?: Logger;
  providerFetch?: FetchFunction;
  backendFetch?: FetchFunction;
  db?: Db;
}

/** Funkcja buduje kontekst: otwiera bazę danych, stosuje migracje, zakłada plan domyślny i wczytuje konta dostawców. */
async function createContext(config: GatewayConfig, options: ContextOptions = {}): Promise<AppContext> {
  const log = options.log ?? createLogger(config.logLevel);
  const db = options.db ?? (await openDatabase(config.database.url));
  await migrate(db);
  const stores = createStores(db);
  await stores.plans.ensure({
    name: config.registration.defaultPlan,
    description: "Plan domyślny",
    requestsPerMinute: 120,
    concurrentRequests: 8,
    dailyTokenLimit: 0,
    monthlyTokenLimit: 0,
    allowedModels: [],
  });
  const box = new SecretBox(config.masterKey);
  const providerConfig = config.provider;
  const providerFetch: FetchFunction = options.providerFetch ?? ((url, init) => fetch(url, init));
  let registry: ProviderRegistry | undefined;
  const pool = new AccountPool(
    { accounts: () => registry?.usableNames() ?? [] },
    {
      balanceInflightWeight: providerConfig.balanceInflightWeight,
      mainSessionReserveThreshold: providerConfig.mainSessionReserveThreshold,
      mainSessionReserveMaxShare: providerConfig.mainSessionReserveMaxShare,
      mainSessionIdleSeconds: providerConfig.mainSessionIdleSeconds,
      replaceStatusCodes: providerConfig.replaceStatusCodes,
      unknownResetInitialSeconds: providerConfig.unknownResetInitialSeconds,
      unknownResetMaxSeconds: providerConfig.unknownResetMaxSeconds,
      exclusionMaxSeconds: providerConfig.exclusionMaxSeconds,
    },
  );
  registry = new ProviderRegistry({ stores, box, pool, config: providerConfig, fetch: providerFetch, log });
  await registry.load();
  const providerLimits = new AccountLimitsState(providerConfig.replaceStatusCodes);
  const meter = new UsageMeter(stores, log);
  const broker = new ModelBroker({ registry, pool, limits: providerLimits, meter, config: providerConfig, log, fetch: providerFetch });
  const clientLimits = new ClientLimits({
    perMinute: 120,
    concurrent: 8,
    queueMax: providerConfig.queueMax,
    queueTimeoutSeconds: providerConfig.queueTimeoutSeconds,
    gatewayConcurrent: providerConfig.gatewayConcurrentRequests,
  });
  const sweep = setInterval(() => {
    pool.expire();
    void stores.tokens.purge(86400).catch(() => undefined);
    void stores.devices.purge().catch(() => undefined);
    void stores.sessions.purge().catch(() => undefined);
  }, 60000);
  sweep.unref?.();
  return {
    config,
    log,
    db,
    stores,
    box,
    auth: new AuthService(stores, config, box, log),
    pool,
    providerLimits,
    registry,
    meter,
    broker,
    clientLimits,
    anonymousLimiter: new SlidingWindow(config.rateLimit.unauthenticatedPerMinute, 60),
    backendFetch: options.backendFetch ?? ((url, init) => fetch(url, init)),
    async close() {
      clearInterval(sweep);
      await db.close();
    },
  };
}

export { createContext };
export type { AppContext, ContextOptions };
