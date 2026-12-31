import { setupIntegration } from "@app/domains/lib/testing/integration";

import { postgresSecretScanningStoresFixture } from "../testing/postgres-secret-scanning-stores-fixture";
import { describeScanConfigStoreContract } from "../testing/scan-config-store-contract";

describe("ScanConfigStore", () => {
  const h = setupIntegration();

  describeScanConfigStoreContract("postgres", () => postgresSecretScanningStoresFixture(h));
});
