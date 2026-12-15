import {
  describeEnrollmentTokenStoreContract,
  inMemoryEnrollmentTokenStoreFixture
} from "../testing/enrollment-token-store-contract";

describeEnrollmentTokenStoreContract("in memory", inMemoryEnrollmentTokenStoreFixture);
