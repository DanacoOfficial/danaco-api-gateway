// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// https://github.com/DanacoOfficial | support@danaco-group.pl
//
// Module:           services/gateway/src/context.ts
// Responsibility:   Assembles all gateway services into one context shared by the HTTP layer, the commands and the tests.
// Dependencies:     ./auth.ts, ./config.ts, ./crypto.ts, ./db.ts, ./log.ts, ./models/account-limits.ts, ./models/broker.ts, ./models/limits.ts, ./models/pool.ts, ./models/registry.ts, ./models/usage.ts, ./store.ts
// Author:           Danaco Official
// Version:          0.2.0, 2026-12-05
// License:          see the LICENSE file or https://www.danaco-group.pl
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
  const db = options.db ?? (await openDatabase(config.database.url, config.database.busyTimeoutSeconds));
  await migrate(db);
  const stores = createStores(db);
  await stores.plans.ensure({
    name: config.registration.defaultPlan,
    description: "Plan domyślny",
    requestsPerMinute: config.registration.defaultPlanRequestsPerMinute,
    concurrentRequests: config.registration.defaultPlanConcurrentRequests,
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
      sessionScanBytes: providerConfig.sessionScanBytes,
      mainSessionReserveThreshold: providerConfig.mainSessionReserveThreshold,
      mainSessionReserveMaxShare: providerConfig.mainSessionReserveMaxShare,
      mainSessionIdleSeconds: providerConfig.mainSessionIdleSeconds,
      mainSessionMaxPins: providerConfig.mainSessionMaxPins,
      replaceStatusCodes: providerConfig.replaceStatusCodes,
      unknownResetInitialSeconds: providerConfig.unknownResetInitialSeconds,
      unknownResetMaxSeconds: providerConfig.unknownResetMaxSeconds,
      exclusionMaxSeconds: providerConfig.exclusionMaxSeconds,
    },
  );
  registry = new ProviderRegistry({ stores, box, pool, config: providerConfig, fetch: providerFetch, log });
  await registry.load();
  const providerLimits = new AccountLimitsState(providerConfig.replaceStatusCodes, providerConfig.modelLimitsMaxPerAccount);
  const meter = new UsageMeter(stores, log, providerConfig.usageCacheSeconds);
  const broker = new ModelBroker({ registry, pool, limits: providerLimits, meter, config: providerConfig, log, fetch: providerFetch });
  const clientLimits = new ClientLimits({
    perMinute: config.registration.defaultPlanRequestsPerMinute,
    concurrent: config.registration.defaultPlanConcurrentRequests,
    windowSeconds: config.rateLimit.windowSeconds,
    queueMax: providerConfig.queueMax,
    queueTimeoutSeconds: providerConfig.queueTimeoutSeconds,
    gatewayConcurrent: providerConfig.gatewayConcurrentRequests,
  });
  const auth = new AuthService(stores, config, box, log);
  const anonymousLimiter = new SlidingWindow(config.rateLimit.unauthenticatedPerMinute, config.rateLimit.windowSeconds, undefined, config.rateLimit.maxTrackedKeys);
  const sweep = setInterval(() => {
    pool.expire();
    void stores.tokens.purge(config.tokens.purgeGraceSeconds).catch(() => undefined);
    void stores.devices.purge(config.tokens.devicePurgeGraceSeconds).catch(() => undefined);
    void stores.sessions.purge().catch(() => undefined);
    void stores.audit.purge(config.maintenance.auditRetentionDays).catch((error: Error) => log.error("audit_purge_failed", { error: error.message }));
  }, config.maintenance.sweepIntervalSeconds * 1000);
  sweep.unref?.();
  const memorySweep = setInterval(() => {
    clientLimits.sweep();
    anonymousLimiter.sweep();
    auth.sweepCache();
    meter.sweep();
    pool.expire();
  }, config.maintenance.memorySweepIntervalSeconds * 1000);
  memorySweep.unref?.();
  return {
    config,
    log,
    db,
    stores,
    box,
    auth,
    pool,
    providerLimits,
    registry,
    meter,
    broker,
    clientLimits,
    anonymousLimiter,
    backendFetch: options.backendFetch ?? ((url, init) => fetch(url, init)),
    /** Metoda zatrzymuje zadanie okresowe i zamyka połączenie z bazą danych. */
    async close() {
      clearInterval(sweep);
      clearInterval(memorySweep);
      await db.close();
    },
  };
}

export { createContext };
export type { AppContext, ContextOptions };

// Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
// Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
// Support: support@danaco-group.pl
