import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { TGatewayStores } from "../services/dependencies";
import { InMemoryGatewayLocks } from "./in-memory-gateway-locks";
import { InMemoryGatewayPoolStore } from "./in-memory-gateway-pool-store";
import { InMemoryGatewayStore } from "./in-memory-gateway-store";
import { InMemoryOrgGatewayCaStore } from "./in-memory-org-gateway-ca-store";
import { InMemoryRelayCaStore } from "./in-memory-relay-ca-store";
import { InMemoryRelayStore } from "./in-memory-relay-store";

// Every gateway store in memory, bundled like the module bundles the Postgres ones, with a runner that rolls them all
// back together.
export const buildInMemoryGatewayStores = () => {
  const gatewayStore = new InMemoryGatewayStore();
  const orgGatewayCaStore = new InMemoryOrgGatewayCaStore();
  const gatewayPoolStore = new InMemoryGatewayPoolStore(gatewayStore);
  const relayStore = new InMemoryRelayStore();
  const relayCaStore = new InMemoryRelayCaStore();
  const snapshotted = [gatewayStore, orgGatewayCaStore, gatewayPoolStore, relayStore, relayCaStore];
  const transactionRunner = new InMemoryTransactionRunner<TGatewayStores>(
    {
      snapshot: () => snapshotted.map((store) => store.snapshot()),
      restore: (snapshot) => (snapshot as unknown[]).forEach((state, index) => snapshotted[index].restore(state))
    },
    (locks) => ({
      gatewayStore,
      orgGatewayCaStore,
      gatewayPoolStore,
      relayStore,
      relayCaStore,
      gatewayLocks: new InMemoryGatewayLocks(locks)
    })
  );
  return { gatewayStore, orgGatewayCaStore, gatewayPoolStore, relayStore, relayCaStore, transactionRunner };
};
