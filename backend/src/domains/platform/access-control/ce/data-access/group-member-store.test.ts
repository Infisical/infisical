import {
  describeGroupMemberStoreContract,
  inMemoryGroupMemberStoreFixture
} from "../testing/group-member-store-contract";

describeGroupMemberStoreContract("in memory", inMemoryGroupMemberStoreFixture);
