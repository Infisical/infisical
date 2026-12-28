import {
  describeOrganizationStoreContract,
  inMemoryOrganizationStoreFixture
} from "../testing/organization-store-contract";

describeOrganizationStoreContract("in memory", inMemoryOrganizationStoreFixture);
