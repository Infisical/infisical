import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { randomId, setupIntegration } from "@app/domains/lib/testing/integration";

import { GatewayPool } from "../models/gateway-pool";
import { describeGatewayPoolStoreContract, TGatewayPoolStoreFixture } from "../testing/gateway-pool-store-contract";
import { GatewayPoolStore } from "./gateway-pool-store";
import { GatewayStore } from "./gateway-store";

describe("GatewayPoolStore", () => {
  const h = setupIntegration();

  const connection = () => poolStoreConnection(h.db, () => h.db);

  const postgresFixture = async (): Promise<TGatewayPoolStoreFixture> => ({
    gatewayPoolStore: new GatewayPoolStore(connection()),
    gatewayStore: new GatewayStore(connection()),
    newOrg: async () => (await h.factories.organization()).id,
    newSubOrg: async (rootOrgId) => (await h.factories.organization({ rootOrgId, parentOrgId: rootOrgId })).id
  });

  describeGatewayPoolStoreContract("postgres", postgresFixture);

  describe("GatewayPoolStore.delete", () => {
    test("should refuse to delete a pool a consumer still references, naming the pool, and keep it", async () => {
      // Setup
      const { org, project } = await h.newTenant();
      const store = new GatewayPoolStore(connection());
      const pool = GatewayPool.create({ orgId: org.id, name: `pool-${randomId()}` });
      await store.insert(pool);
      await h.db(TableName.HsmConnector).insert({
        projectId: project.id,
        name: `hsm-${randomId()}`.slice(0, 32),
        gatewayPoolId: pool.id,
        encryptedCredentials: Buffer.from("encrypted")
      });

      // Action
      const result = store.delete(pool);

      // Assert
      await expect(result).rejects.toThrow(RuleViolationError);
      await expect(store.delete(pool)).rejects.toThrow(
        `Cannot delete pool "${pool.name}" because it is referenced by one or more consumer configurations. Remove the pool reference from those configs first.`
      );
      expect(await store.findById(pool.id)).not.toBeNull();
    });
  });
});
