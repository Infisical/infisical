import { describeResourceStoreContract } from "../testing/resource-store-contract";
import { inMemorySecretScanningStoresFixture } from "../testing/secret-scanning-stores-fixture";

describeResourceStoreContract("in memory", inMemorySecretScanningStoresFixture);
