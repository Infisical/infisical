import { describeSessionStoreContract, inMemorySessionStoreFixture } from "../testing/session-store-contract";

describeSessionStoreContract("in memory", inMemorySessionStoreFixture);
