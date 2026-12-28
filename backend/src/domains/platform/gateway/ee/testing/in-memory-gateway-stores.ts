import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { TGatewayStores } from "../services/dependencies";
import { InMemoryGatewayLocks } from "./in-memory-gateway-locks";
import { InMemoryGatewayPoolStore } from "./in-memory-gateway-pool-store";
import { InMemoryGatewayStore } from "./in-memory-gateway-store";
import { InMemoryInstanceRelayCaStore } from "./in-memory-instance-relay-ca-store";
import { InMemoryOrgGatewayCaStore } from "./in-memory-org-gateway-ca-store";
import { InMemoryOrgRelayCaStore } from "./in-memory-org-relay-ca-store";
import { InMemoryRelayStore } from "./in-memory-relay-store";

// Every gateway store in memory, bundled like the module bundles the Postgres ones, with a runner that rolls them all
// back together.
export const buildInMemoryGatewayStores = () => {
  const gatewayStore = new InMemoryGatewayStore();
  const orgGatewayCaStore = new InMemoryOrgGatewayCaStore();
  const gatewayPoolStore = new InMemoryGatewayPoolStore(gatewayStore);
  const relayStore = new InMemoryRelayStore();
  const instanceRelayCaStore = new InMemoryInstanceRelayCaStore();
  const orgRelayCaStore = new InMemoryOrgRelayCaStore();
  const snapshotted = [
    gatewayStore,
    orgGatewayCaStore,
    gatewayPoolStore,
    relayStore,
    instanceRelayCaStore,
    orgRelayCaStore
  ];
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
      instanceRelayCaStore,
      orgRelayCaStore,
      gatewayLocks: new InMemoryGatewayLocks(locks)
    })
  );
  return {
    gatewayStore,
    orgGatewayCaStore,
    gatewayPoolStore,
    relayStore,
    instanceRelayCaStore,
    orgRelayCaStore,
    transactionRunner
  };
};
