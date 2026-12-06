import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { AccessTokenPolicy } from "../models/access-token-policy";
import { Identity } from "../models/identity";
import { describeAuthMethodStoreContract } from "../testing/auth-method-store-contract";
import { tlsCertAuthFactory } from "../testing/tls-cert-auth-factory";
import { IdentityStore } from "./identity-store";
import { TlsCertAuthStore } from "./tls-cert-auth-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

describe("TlsCertAuthStore", () => {
  const h = setupIntegration();
  const connection = () => poolStoreConnection(h.db, () => h.db);

  const newIdentityId = async () => {
    const org = await h.factories.organization();
    const identity = Identity.create({ name: `identity-${randomId()}`, orgId: org.id });
    await new IdentityStore(connection()).insert(identity);
    return identity.id;
  };

  describeAuthMethodStoreContract(
    "TlsCertAuthStore contract: postgres",
    async () => ({ store: new TlsCertAuthStore(connection()), newIdentityId }),
    tlsCertAuthFactory
  );

  test("should keep the CA bytes and clear the allow lists on update", async () => {
    // Setup
    const store = new TlsCertAuthStore(connection());
    const policy = AccessTokenPolicy.create({
      accessTokenTTL: 3600,
      accessTokenMaxTTL: 7200,
      accessTokenNumUsesLimit: 0,
      accessTokenPeriod: 0,
      accessTokenTrustedIps: []
    });
    const config = tlsCertAuthFactory.create(await newIdentityId(), policy);
    await store.insert(config);
    tlsCertAuthFactory.change(config, policy);

    // Action
    await store.update(config);
    const found = await store.findByIdentityId(config.identityId);

    // Assert
    expect(found?.toJSON()).toMatchObject({
      encryptedCaCertificate: Buffer.from("rotated-ca"),
      allowedCommonNames: null,
      allowedSubjectAltNames: null,
      verifyClientCertificateChain: true,
      bindAccessTokenToCertificate: true
    });
  });
});
