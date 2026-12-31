import { describeScanConfigStoreContract } from "../testing/scan-config-store-contract";
import { inMemorySecretScanningStoresFixture } from "../testing/secret-scanning-stores-fixture";

describeScanConfigStoreContract("in memory", inMemorySecretScanningStoresFixture);
