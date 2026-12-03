import {
  describeLegacyIdentityNameStoreContract,
  inMemoryLegacyIdentityNameStoreFixture
} from "../testing/legacy-identity-name-store-contract";

describeLegacyIdentityNameStoreContract("in memory", inMemoryLegacyIdentityNameStoreFixture);
