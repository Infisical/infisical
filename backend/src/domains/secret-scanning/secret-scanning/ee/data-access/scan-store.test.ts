import { describeScanStoreContract } from "../testing/scan-store-contract";
import { inMemorySecretScanningStoresFixture } from "../testing/secret-scanning-stores-fixture";

describeScanStoreContract("in memory", inMemorySecretScanningStoresFixture);
