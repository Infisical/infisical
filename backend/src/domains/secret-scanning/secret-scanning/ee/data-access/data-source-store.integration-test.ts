import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeDataSourceStoreContract } from "../testing/data-source-store-contract";
import { postgresSecretScanningStoresFixture } from "../testing/postgres-secret-scanning-stores-fixture";

describe("DataSourceStore", () => {
  const h = setupIntegration();

  describeDataSourceStoreContract("postgres", () => postgresSecretScanningStoresFixture(h));
});
