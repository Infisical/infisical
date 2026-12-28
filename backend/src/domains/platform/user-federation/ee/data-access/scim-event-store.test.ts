import { describeScimEventStoreContract, inMemoryScimEventStoreFixture } from "../testing/scim-event-store-contract";

describeScimEventStoreContract("in memory", inMemoryScimEventStoreFixture);
