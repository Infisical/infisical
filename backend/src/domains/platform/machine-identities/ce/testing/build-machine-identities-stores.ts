import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { AwsAuth, TAwsAuthRecord } from "../models/aws-auth";
import { TokenAuth, TTokenAuthRecord } from "../models/token-auth";
import { TMachineIdentitiesStores } from "../services/dependencies";
import { InMemoryAccessTokenStore } from "./in-memory-access-token-store";
import { InMemoryAuthMethodStore } from "./in-memory-auth-method-store";
import { InMemoryClientSecretStore } from "./in-memory-client-secret-store";
import { InMemoryIdentityStore } from "./in-memory-identity-store";
import { InMemoryRevocationStore } from "./in-memory-revocation-store";
import { InMemoryUniversalAuthStore } from "./in-memory-universal-auth-store";

// One set of in-memory stores and a transaction runner over them that rolls them all back together.
export const buildMachineIdentitiesStores = () => {
  const identityStore = new InMemoryIdentityStore();
  const stores = {
    identityStore,
    accessTokenStore: new InMemoryAccessTokenStore(identityStore),
    revocationStore: new InMemoryRevocationStore(),
    universalAuthStore: new InMemoryUniversalAuthStore(),
    clientSecretStore: new InMemoryClientSecretStore(),
    tokenAuthStore: new InMemoryAuthMethodStore((record: TTokenAuthRecord) => TokenAuth.restore(record)),
    awsAuthStore: new InMemoryAuthMethodStore((record: TAwsAuthRecord) => AwsAuth.restore(record))
  };
  const state = {
    snapshot: () => new Map(Object.entries(stores).map(([name, store]) => [name, store.snapshot()])),
    restore: (snapshot: unknown) => {
      const byName = snapshot as Map<string, unknown>;
      Object.entries(stores).forEach(([name, store]) => store.restore(byName.get(name)));
    }
  };
  const transactionRunner = new InMemoryTransactionRunner<TMachineIdentitiesStores>(state, (locks) => ({
    ...stores,
    locks
  }));
  return { ...stores, transactionRunner };
};
