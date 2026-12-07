import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { Identity } from "../models/identity";
import { describeAuthMethodStoreContract } from "../testing/auth-method-store-contract";
import { spiffeAuthFactory } from "../testing/federated-auth-method-factories";
import { describeSpiffeAuthStoreContract } from "../testing/spiffe-auth-store-contract";
import { IdentityStore } from "./identity-store";
import { SpiffeAuthStore } from "./spiffe-auth-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

describe("SPIFFE Auth store", () => {
  const h = setupIntegration();
  const connection = () => poolStoreConnection(h.db, () => h.db);

  const newIdentityId = async () => {
    const org = await h.factories.organization();
    const identity = Identity.create({ name: `identity-${randomId()}`, orgId: org.id });
    await new IdentityStore(connection()).insert(identity);
    return identity.id;
  };

  describeAuthMethodStoreContract(
    "SpiffeAuthStore contract: postgres",
    async () => ({ store: new SpiffeAuthStore(connection()), newIdentityId }),
    spiffeAuthFactory
  );

  describeSpiffeAuthStoreContract("SpiffeAuthStore cached bundle contract: postgres", async () => ({
    store: new SpiffeAuthStore(connection()),
    newIdentityId
  }));
});
