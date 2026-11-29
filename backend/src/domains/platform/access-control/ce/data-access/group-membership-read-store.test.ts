import {
  describeGroupMembershipReadStoreContract,
  inMemoryGroupMembershipReadStoreFixture
} from "../testing/group-membership-read-store-contract";

describeGroupMembershipReadStoreContract("in memory", inMemoryGroupMembershipReadStoreFixture);
