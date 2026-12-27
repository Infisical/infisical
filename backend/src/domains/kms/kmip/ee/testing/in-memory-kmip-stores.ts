import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { TKmipStores } from "../services/dependencies";
import { InMemoryKmipClientCertificateStore } from "./in-memory-kmip-client-certificate-store";
import { InMemoryKmipClientStore } from "./in-memory-kmip-client-store";
import { InMemoryKmipLocks } from "./in-memory-kmip-locks";
import { InMemoryKmipServerCertificateStore } from "./in-memory-kmip-server-certificate-store";
import { InMemoryKmipServerStore } from "./in-memory-kmip-server-store";
import { InMemoryOrgKmipCaStore } from "./in-memory-org-kmip-ca-store";

// Every KMIP store in memory, bundled like the module bundles the Postgres ones, with a runner that rolls them all
// back together.
export const buildInMemoryKmipStores = () => {
  const kmipClientStore = new InMemoryKmipClientStore();
  const stores = {
    kmipClientStore,
    kmipClientCertificateStore: new InMemoryKmipClientCertificateStore(kmipClientStore),
    kmipServerStore: new InMemoryKmipServerStore(),
    kmipServerCertificateStore: new InMemoryKmipServerCertificateStore(),
    orgKmipCaStore: new InMemoryOrgKmipCaStore()
  };
  const snapshotted = Object.values(stores);
  const transactionRunner = new InMemoryTransactionRunner<TKmipStores>(
    {
      snapshot: () => snapshotted.map((store) => store.snapshot()),
      restore: (snapshot) => (snapshot as unknown[]).forEach((state, index) => snapshotted[index].restore(state))
    },
    (locks) => ({ ...stores, kmipLocks: new InMemoryKmipLocks(locks) })
  );
  return { ...stores, transactionRunner };
};
