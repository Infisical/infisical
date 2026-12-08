import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { AccessTokenPolicy } from "../models/access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "../models/auth-method-config";
import { Identity } from "../models/identity";
import { awsAuthFactory, tokenAuthFactory, universalAuthFactory } from "../testing/auth-method-factories";
import { describeAuthMethodStoreContract } from "../testing/auth-method-store-contract";
import { describeClientSecretStoreContract } from "../testing/client-secret-store-contract";
import { describeUniversalAuthStoreContract } from "../testing/universal-auth-store-contract";
import { AuthMethodStore } from "./auth-method-store";
import { AwsAuthStore } from "./aws-auth-store";
import { ClientSecretStore } from "./client-secret-store";
import { IdentityStore } from "./identity-store";
import { TokenAuthStore } from "./token-auth-store";
import { UniversalAuthStore } from "./universal-auth-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

describe("Auth method stores", () => {
  const h = setupIntegration();
  const connection = () => poolStoreConnection(h.db, () => h.db);

  const newIdentityId = async () => {
    const org = await h.factories.organization();
    const identity = Identity.create({ name: `identity-${randomId()}`, orgId: org.id });
    await new IdentityStore(connection()).insert(identity);
    return identity.id;
  };

  describeAuthMethodStoreContract(
    "AwsAuthStore contract: postgres",
    async () => ({ store: new AwsAuthStore(connection()), newIdentityId }),
    awsAuthFactory
  );

  describeAuthMethodStoreContract(
    "TokenAuthStore contract: postgres",
    async () => ({ store: new TokenAuthStore(connection()), newIdentityId }),
    tokenAuthFactory
  );

  describeUniversalAuthStoreContract("postgres", async () => ({
    store: new UniversalAuthStore(connection()),
    newIdentityId
  }));

  describeClientSecretStoreContract("postgres", async () => ({
    clientSecretStore: new ClientSecretStore(connection()),
    newUniversalAuthId: async () => {
      const universalAuth = universalAuthFactory.create(
        await newIdentityId(),
        AccessTokenPolicy.create({
          accessTokenTTL: 3600,
          accessTokenMaxTTL: 7200,
          accessTokenNumUsesLimit: 0,
          accessTokenPeriod: 0,
          accessTokenTrustedIps: []
        })
      );
      await new UniversalAuthStore(connection()).insert(universalAuth);
      return universalAuth.id;
    },
    backdate: async (clientSecretId, createdAt) => {
      await h
        .db(TableName.IdentityUaClientSecret)
        .where({ id: clientSecretId })
        .update({ createdAt } as never);
    }
  }));

  describe("AuthMethodStore on a table without accessTokenPeriod", () => {
    type TPeriodlessRecord = TAuthMethodConfigRecord & { encryptedCaCertificate: Buffer };
    const restore = (record: TPeriodlessRecord, changes: Partial<TPeriodlessRecord> = {}) => ({
      id: record.id,
      identityId: record.identityId,
      policy: policyOf({ ...record, ...changes }),
      toJSON: () => ({ ...record, ...changes }),
      changes: () => changes
    });
    const store = () =>
      new AuthMethodStore(connection(), {
        table: TableName.IdentityTlsCertAuth,
        name: "IdentityTlsCertAuth",
        restore,
        withoutAccessTokenPeriod: true
      });
    const configFor = (identityId: string): TPeriodlessRecord => ({
      ...newAuthMethodConfigRecord(
        identityId,
        AccessTokenPolicy.create({
          accessTokenTTL: 3600,
          accessTokenMaxTTL: 7200,
          accessTokenNumUsesLimit: 0,
          accessTokenPeriod: 0,
          accessTokenTrustedIps: []
        })
      ),
      encryptedCaCertificate: Buffer.from("ca")
    });

    test("should insert, update and read a config with the period read as 0", async () => {
      // Setup
      const record = configFor(await newIdentityId());

      // Action
      await store().insert(restore(record));
      await store().update(restore(record, { accessTokenTTL: 60, accessTokenPeriod: 0 }));
      const found = await store().findByIdentityId(record.identityId);

      // Assert
      expect(found?.policy.toJSON()).toMatchObject({ accessTokenTTL: 60, accessTokenPeriod: 0 });
    });
  });
});
