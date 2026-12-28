import { describeRevocationStoreContract, inMemoryRevocationStoreFixture } from "../testing/revocation-store-contract";

describeRevocationStoreContract("in memory", inMemoryRevocationStoreFixture);
