import { AwsAuth, TAwsAuthRecord } from "../models/aws-auth";
import { awsAuthFactory } from "../testing/auth-method-factories";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { InMemoryAuthMethodStore } from "../testing/in-memory-auth-method-store";

describeAuthMethodStoreContract(
  "AwsAuthStore contract: in memory",
  async () => ({
    store: new InMemoryAuthMethodStore((record: TAwsAuthRecord) => AwsAuth.restore(record)),
    newIdentityId: inMemoryIdentityId
  }),
  awsAuthFactory
);
