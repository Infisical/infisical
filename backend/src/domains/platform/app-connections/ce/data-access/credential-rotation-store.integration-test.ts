import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeCredentialRotationStoreContract } from "../testing/credential-rotation-store-contract";
import { AppConnectionStore } from "./app-connection-store";
import { CredentialRotationStore } from "./credential-rotation-store";

const h = setupIntegration();

describeCredentialRotationStoreContract("CredentialRotationStore", async () => ({
  store: new CredentialRotationStore(poolStoreConnection(h.db)),
  connectionStore: new AppConnectionStore(poolStoreConnection(h.db)),
  newOrg: async () => (await h.factories.organization()).id
}));
