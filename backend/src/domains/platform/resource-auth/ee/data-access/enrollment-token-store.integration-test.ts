import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { ResourceAuthMethodType } from "../../ce/models/auth-method";
import { ResourceType } from "../../ce/models/resource-ref";
import { ResourceAuthBinding } from "../models/resource-auth-binding";
import { describeEnrollmentTokenStoreContract } from "../testing/enrollment-token-store-contract";
import { EnrollmentTokenStore } from "./enrollment-token-store";
import { ResourceAuthBindingStore } from "./resource-auth-binding-store";

describe("EnrollmentTokenStore", () => {
  const h = setupIntegration();

  describeEnrollmentTokenStoreContract("postgres", async () => {
    const connection = poolStoreConnection(h.db, () => h.db);
    const bindings = new ResourceAuthBindingStore(connection);
    return {
      enrollmentTokenStore: new EnrollmentTokenStore(connection),
      newBinding: async () => {
        const org = await h.factories.organization();
        const [gateway] = await h
          .db(TableName.GatewayV2)
          .insert({ orgId: org.id, name: `gw-${randomId()}` })
          .returning("id");
        const binding = ResourceAuthBinding.create({
          resource: { type: ResourceType.Gateway, id: gateway.id },
          method: ResourceAuthMethodType.Token,
          config: null
        });
        await bindings.insert(binding);
        return { bindingId: binding.id, orgId: org.id };
      }
    };
  });
});
