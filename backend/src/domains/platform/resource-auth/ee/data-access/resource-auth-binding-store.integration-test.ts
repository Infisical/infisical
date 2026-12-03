import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { ResourceType } from "../../ce/models/resource-ref";
import { describeResourceAuthBindingStoreContract } from "../testing/resource-auth-binding-store-contract";
import { ResourceAuthBindingStore } from "./resource-auth-binding-store";

describe("ResourceAuthBindingStore", () => {
  const h = setupIntegration();

  const newGateway = async () => {
    const org = await h.factories.organization();
    const [row] = await h
      .db(TableName.GatewayV2)
      .insert({ orgId: org.id, name: `gw-${randomId()}` })
      .returning("id");
    return row.id as string;
  };

  describeResourceAuthBindingStoreContract("postgres", async () => ({
    resourceAuthBindingStore: new ResourceAuthBindingStore(poolStoreConnection(h.db, () => h.db)),
    resourceTypes: Object.values(ResourceType),
    newGateway,
    newGatewayPool: async () => {
      const org = await h.factories.organization();
      const [row] = await h
        .db(TableName.GatewayPool)
        .insert({ orgId: org.id, name: `pool-${randomId()}` })
        .returning("id");
      return row.id as string;
    },
    newResource: async (type) => {
      if (type === ResourceType.Gateway) return { type, id: await newGateway() };
      if (type === ResourceType.Relay) {
        const [row] = await h
          .db(TableName.Relay)
          .insert({ name: `relay-${randomId()}`, host: "relay.test" })
          .returning("id");
        return { type, id: row.id as string };
      }
      if (type === ResourceType.Kmip) {
        const org = await h.factories.organization();
        const [row] = await h
          .db(TableName.KmipServer)
          .insert({ orgId: org.id, name: `kmip-${randomId()}` })
          .returning("id");
        return { type, id: row.id as string };
      }
      const { project } = await h.newTenant();
      const [row] = await h
        .db(TableName.AgentVaultProxy)
        .insert({ projectId: project.id, name: `proxy-${randomId()}` })
        .returning("id");
      return { type, id: row.id as string };
    }
  }));
});
