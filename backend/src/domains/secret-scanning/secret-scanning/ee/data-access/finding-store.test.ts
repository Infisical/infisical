import { describeFindingStoreContract } from "../testing/finding-store-contract";
import { inMemorySecretScanningStoresFixture } from "../testing/secret-scanning-stores-fixture";

describeFindingStoreContract("in memory", inMemorySecretScanningStoresFixture);
