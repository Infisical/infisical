import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeFindingStoreContract } from "../testing/finding-store-contract";
import { postgresSecretScanningStoresFixture } from "../testing/postgres-secret-scanning-stores-fixture";

describe("FindingStore", () => {
  const h = setupIntegration();

  describeFindingStoreContract("postgres", () => postgresSecretScanningStoresFixture(h));
});
