import { setupIntegration } from "@app/domains/lib/testing/integration";

import {
  buildTransactionStores,
  postgresSecretScanningStoresFixture
} from "../testing/postgres-secret-scanning-stores-fixture";
import { describeResourceStoreContract } from "../testing/resource-store-contract";
import { buildScenario } from "../testing/secret-scanning-stores-fixture";
import { waitForBlockedBy } from "../testing/wait-for-blocked";

describe("ResourceStore", () => {
  const h = setupIntegration();

  describeResourceStoreContract("postgres", () => postgresSecretScanningStoresFixture(h));

  describe("ResourceStore.listByDataSourceIdForUpdate", () => {
    test("should hold a second request until the first one's transaction ends", async () => {
      // Setup
      const fixture = await postgresSecretScanningStoresFixture(h);
      const { dataSourceId, id } = await buildScenario(fixture).resource();
      const first = await h.db.transaction();
      const { resourceStore } = buildTransactionStores(first);
      const [locked] = await resourceStore.listByDataSourceIdForUpdate({ dataSourceId });
      await resourceStore.saveName(locked.rename("acme/renamed"));

      // Action
      const second = fixture.inTransaction((stores) =>
        stores.resourceStore.listByDataSourceIdForUpdate({ dataSourceId })
      );
      await waitForBlockedBy(h.db, first);
      await first.commit();

      // Assert
      expect(await second).toMatchObject([{ id, name: "acme/renamed" }]);
    });
  });
});
