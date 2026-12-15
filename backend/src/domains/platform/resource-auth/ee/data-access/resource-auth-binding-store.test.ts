import {
  describeResourceAuthBindingStoreContract,
  inMemoryResourceAuthBindingStoreFixture
} from "../testing/resource-auth-binding-store-contract";

describeResourceAuthBindingStoreContract("in memory", inMemoryResourceAuthBindingStoreFixture);
