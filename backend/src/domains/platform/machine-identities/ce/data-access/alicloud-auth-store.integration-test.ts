import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { Identity } from "../models/identity";
import { describeAuthMethodStoreContract } from "../testing/auth-method-store-contract";
import { aliCloudAuthFactory } from "../testing/cloud-auth-method-factories";
import { AliCloudAuthStore } from "./alicloud-auth-store";
import { IdentityStore } from "./identity-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

describe("AliCloudAuthStore", () => {
  const h = setupIntegration();
  const connection = () => poolStoreConnection(h.db, () => h.db);

  const newIdentityId = async () => {
    const org = await h.factories.organization();
    const identity = Identity.create({ name: `identity-${randomId()}`, orgId: org.id });
    await new IdentityStore(connection()).insert(identity);
    return identity.id;
  };

  describeAuthMethodStoreContract(
    "AliCloudAuthStore contract: postgres",
    async () => ({ store: new AliCloudAuthStore(connection()), newIdentityId }),
    aliCloudAuthFactory
  );
});
