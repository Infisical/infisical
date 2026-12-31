import { describeDataSourceStoreContract } from "../testing/data-source-store-contract";
import { inMemorySecretScanningStoresFixture } from "../testing/secret-scanning-stores-fixture";

describeDataSourceStoreContract("in memory", inMemorySecretScanningStoresFixture);
