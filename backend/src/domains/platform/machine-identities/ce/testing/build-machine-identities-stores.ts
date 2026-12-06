import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { TMachineIdentitiesStores } from "../services/dependencies";
import { InMemoryAccessTokenStore } from "./in-memory-access-token-store";
import { InMemoryIdentityStore } from "./in-memory-identity-store";
import { InMemoryRevocationStore } from "./in-memory-revocation-store";

// One set of in-memory stores and a transaction runner over them that rolls all three back together.
export const buildMachineIdentitiesStores = () => {
  const identityStore = new InMemoryIdentityStore();
  const accessTokenStore = new InMemoryAccessTokenStore(identityStore);
  const revocationStore = new InMemoryRevocationStore();
  const state = {
    snapshot: () => ({
      identities: identityStore.snapshot(),
      accessTokens: accessTokenStore.snapshot(),
      revocations: revocationStore.snapshot()
    }),
    restore: (snapshot: unknown) => {
      const { identities, accessTokens, revocations } = snapshot as Record<string, unknown>;
      identityStore.restore(identities);
      accessTokenStore.restore(accessTokens);
      revocationStore.restore(revocations);
    }
  };
  const transactionRunner = new InMemoryTransactionRunner<TMachineIdentitiesStores>(state, (locks) => ({
    identityStore,
    accessTokenStore,
    revocationStore,
    locks
  }));
  return { identityStore, accessTokenStore, revocationStore, transactionRunner };
};
