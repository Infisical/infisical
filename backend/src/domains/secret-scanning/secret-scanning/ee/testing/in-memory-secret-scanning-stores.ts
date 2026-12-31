import { AsyncLocalStorage } from "node:async_hooks";

import type { TTransactionRunner } from "@app/domains/lib/transactions";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { TSecretScanningStores } from "../services/dependencies";
import { InMemoryDataSourceStore } from "./in-memory-data-source-store";
import { InMemoryFindingStore } from "./in-memory-finding-store";
import { InMemoryResourceStore } from "./in-memory-resource-store";
import { InMemoryScanConfigStore } from "./in-memory-scan-config-store";
import { InMemoryScanStore } from "./in-memory-scan-store";
import { InMemorySecretScanningState } from "./in-memory-secret-scanning-state";
import { poolAccess, TInMemoryStoreAccess, transactionAccess } from "./in-memory-store-access";

// Every store in memory over one `state`, bundled like the module bundles the Postgres ones, with a runner that rolls
// them all back together. Seed rows through `state`. As on Postgres, only the stores a run gives can lock, and the
// others can't write while the caller is inside a run: that write would survive its rollback.
export const buildInMemorySecretScanningStores = () => {
  const state = new InMemorySecretScanningState();
  const currentRun = new AsyncLocalStorage<{ isOpen: boolean }>();

  const buildStores = (access: TInMemoryStoreAccess) => ({
    dataSourceStore: new InMemoryDataSourceStore(state, access),
    resourceStore: new InMemoryResourceStore(state, access),
    scanStore: new InMemoryScanStore(state, access),
    findingStore: new InMemoryFindingStore(state, access),
    scanConfigStore: new InMemoryScanConfigStore(state, access)
  });

  const trackRuns = (runner: TTransactionRunner<TSecretScanningStores>): TTransactionRunner<TSecretScanningStores> => ({
    within: (tx) => trackRuns(runner.within(tx)),
    run: (work) =>
      runner.run(async (ctx) => {
        const run = { isOpen: true };
        try {
          return await currentRun.run(run, () => work(ctx));
        } finally {
          // Work the run started and didn't wait for keeps this context after the run ends.
          run.isOpen = false;
        }
      })
  });

  return {
    ...buildStores(poolAccess(() => currentRun.getStore()?.isOpen ?? false)),
    state,
    transactionRunner: trackRuns(new InMemoryTransactionRunner(state, () => buildStores(transactionAccess)))
  };
};
