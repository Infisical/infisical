import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { AccessTokenPolicy } from "../models/access-token-policy";
import { Identity } from "../models/identity";
import { LdapAuth } from "../models/ldap-auth";
import { LOCKOUT_DEFAULTS } from "../testing/auth-method-factories";
import { describeAuthMethodStoreContract } from "../testing/auth-method-store-contract";
import { insertAuthTemplate } from "../testing/insert-auth-template";
import { ldapAuthFactory } from "../testing/ldap-auth-factory";
import { describeTemplateLinkedConfigStoreContract } from "../testing/template-linked-config-store-contract";
import { ldapTemplateLinkedFactory } from "../testing/template-linked-factories";
import { IdentityStore } from "./identity-store";
import { LdapAuthStore } from "./ldap-auth-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const POLICY = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

describe("LdapAuthStore", () => {
  const h = setupIntegration();
  const connection = () => poolStoreConnection(h.db, () => h.db);

  const newIdentityId = async () => {
    const org = await h.factories.organization();
    const identity = Identity.create({ name: `identity-${randomId()}`, orgId: org.id });
    await new IdentityStore(connection()).insert(identity);
    return identity.id;
  };

  const unrestricted = (identityId: string) =>
    LdapAuth.create({
      identityId,
      policy: POLICY,
      lockout: LOCKOUT_DEFAULTS,
      url: "ldap://ldap.example.com",
      searchBase: "dc=example,dc=com",
      searchFilter: "(uid={{username}})",
      encryptedBindDN: Buffer.from("bind-dn"),
      encryptedBindPass: Buffer.from("bind-pass"),
      encryptedLdapCaCertificate: null,
      allowedFields: null,
      templateId: null
    });

  const storedRow = (identityId: string) =>
    h.db(TableName.IdentityLdapAuth).where({ identityId }).first<{ allowedFields: unknown; searchFilter: string }>();

  describeAuthMethodStoreContract(
    "LdapAuthStore contract: postgres",
    async () => ({ store: new LdapAuthStore(connection()), newIdentityId }),
    ldapAuthFactory
  );

  describeTemplateLinkedConfigStoreContract(
    "LdapAuthStore template link contract: postgres",
    async () => ({
      store: new LdapAuthStore(connection()),
      newIdentityId,
      newTemplateId: () => insertAuthTemplate(h, "ldap")
    }),
    ldapTemplateLinkedFactory
  );

  test("should store a config with no allowed fields as null, so it restricts no user", async () => {
    // Setup
    const store = new LdapAuthStore(connection());
    const config = unrestricted(await newIdentityId());

    // Action
    await store.insert(config);
    const found = await store.findByIdentityId(config.identityId);

    // Assert
    expect(found?.toJSON().allowedFields).toBeNull();
    expect(found?.findUserRefusal({ uid: "anyone" })).toBeNull();
    expect((await storedRow(config.identityId))?.allowedFields).toBeNull();
  });

  test("should keep null allowed fields null on an update that sets none", async () => {
    // Setup
    const store = new LdapAuthStore(connection());
    const config = unrestricted(await newIdentityId());
    await store.insert(config);
    config.update({ searchFilter: "(mail={{username}})", templateId: null, lockout: {} }, POLICY);

    // Action
    await store.update(config);

    // Assert
    const row = await storedRow(config.identityId);
    expect(row?.allowedFields).toBeNull();
    expect(row?.searchFilter).toBe("(mail={{username}})");
  });

  test("should keep the encrypted credentials, the CA bytes and the allowed fields", async () => {
    // Setup
    const store = new LdapAuthStore(connection());
    const config = ldapAuthFactory.create(await newIdentityId(), POLICY);

    // Action
    await store.insert(config);
    const found = await store.findByIdentityId(config.identityId);

    // Assert
    expect(found?.toJSON()).toMatchObject({
      encryptedBindDN: Buffer.from("encrypted-bind-dn"),
      encryptedBindPass: Buffer.from("encrypted-bind-pass"),
      encryptedLdapCaCertificate: Buffer.from("encrypted-ca"),
      allowedFields: [{ key: "department", value: "engineering,platform" }]
    });
  });
});
