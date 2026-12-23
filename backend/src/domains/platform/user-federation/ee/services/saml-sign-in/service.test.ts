import { OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { Group } from "@app/domains/platform/access-control/ce/module";
import { LoginMethod } from "@app/domains/platform/instance-config-core/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { FakeOrgUserMembershipService } from "@app/domains/platform/organizations/ce/testing/fake-org-user-membership-service";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { signInAuditsOf, UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { InMemoryOrgSsoSettingsStore } from "../../../ce/testing/in-memory-org-sso-settings-store";
import { SamlConfig } from "../../models/saml-config";
import { SamlProviders } from "../../models/sso-config-fields";
import {
  FakeFederatedAccountService,
  FakeUserGroupMemberships,
  FakeVerifiedEmailDomains,
  InMemorySamlAssertionReplayCache
} from "../../testing/fake-sign-in-collaborators";
import { InMemorySamlConfigStore } from "../../testing/in-memory-saml-config-store";
import { SsoSignInFlow } from "../helpers/sso-sign-in";
import { SamlSignInService, TSamlSignInInput } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const ORG_ID = "6f1c9d3e-3b7a-4d2e-9a51-0c2f4b8e7a10";
const SITE_URL = "https://app.example.com";

const UNOWNED_DOMAIN_MESSAGE =
  "The email you attempted to login in with is not a part of the accepted domains of the selected organization. Please consult with your organization admin for further assistance.";

const arrange = ({
  authEnforced = false,
  groups = true,
  enabledLoginMethods,
  trustSsoEmails = false,
  isCloud = false
}: {
  authEnforced?: boolean;
  groups?: boolean;
  enabledLoginMethods?: string[];
  trustSsoEmails?: boolean;
  isCloud?: boolean;
} = {}) => {
  const kms = new FakeKmsCore();
  const samlConfigStore = new InMemorySamlConfigStore();
  const organizations = new FakeOrganizationsService();
  const orgSsoSettingsStore = new InMemoryOrgSsoSettingsStore();
  orgSsoSettingsStore.addOrg(ORG_ID, { authEnforced, trustSsoEmails });
  const license = new FakeLicenseService().setPlan(ORG_ID, { groups });
  const usageMetering = new FakeUsageMeteringService();
  const verifiedEmailDomains = new FakeVerifiedEmailDomains().own(ORG_ID, "example.com");
  const accounts = new FakeFederatedAccountService();
  const orgMemberships = new FakeOrgUserMembershipService();
  const memberships = new FakeUserGroupMemberships();
  memberships.rootOrgId = ORG_ID;
  const replayCache = new InMemorySamlAssertionReplayCache();
  const groupManagementService = {
    listOrgGroups: vi.fn().mockResolvedValue([]),
    createGroup: vi.fn(async ({ name, slug, orgId }: { name: string; slug: string; orgId: string }) => ({
      id: `new-${name}`,
      name,
      slug,
      orgId
    }))
  };
  const groupService = { findUserGroupsInOrg: vi.fn().mockResolvedValue([]) };

  const service = new SamlSignInService(
    samlConfigStore,
    new SsoSignInFlow(
      new FakeInstanceConfigService({ settings: { enabledLoginMethods } }),
      verifiedEmailDomains,
      accounts,
      organizations,
      orgSsoSettingsStore,
      orgMemberships,
      usageMetering,
      { isCloud }
    ),
    organizations,
    verifiedEmailDomains,
    license,
    kms.kmsDataKeyService,
    groupManagementService as never,
    groupService as never,
    memberships,
    replayCache,
    SITE_URL
  );

  const encryptFor = async (value: string) => {
    const { encryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: ORG_ID
    });
    return encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
  };

  const seedConfig = async ({
    isActive = true,
    enableGroupSync = false,
    authProvider = SamlProviders.GOOGLE_SAML
  }: { isActive?: boolean; enableGroupSync?: boolean; authProvider?: SamlProviders } = {}) =>
    samlConfigStore.insert(
      SamlConfig.create(
        {
          orgId: ORG_ID,
          authProvider,
          isActive,
          enableGroupSync,
          encryptedSamlEntryPoint: await encryptFor("https://idp.example.com/sso"),
          encryptedSamlIssuer: await encryptFor("https://idp.example.com"),
          encryptedSamlCertificate: await encryptFor("-----BEGIN CERTIFICATE-----")
        },
        { hasCertificate: true }
      )
    );

  return {
    service,
    orgMemberships,
    samlConfigStore,
    organizations,
    verifiedEmailDomains,
    accounts,
    memberships,
    replayCache,
    groupManagementService,
    groupService,
    usageMetering,
    seedConfig
  };
};

const signInInput = (overrides: Partial<TSamlSignInInput> = {}): TSamlSignInInput => ({
  externalId: "ext-1",
  email: "Alice@Example.com",
  firstName: "Alice",
  lastName: "Smith",
  authProvider: AuthMethod.GOOGLE_SAML,
  orgId: ORG_ID,
  ip: "127.0.0.1",
  userAgent: "test",
  ...overrides
});

const assertionFor = ({ id, issuedAt, notOnOrAfter }: { id?: string; issuedAt?: Date; notOnOrAfter?: Date }) => ({
  Assertion: [
    {
      $: { ID: id, IssueInstant: issuedAt?.toISOString() },
      Conditions: [{ $: { NotOnOrAfter: notOnOrAfter?.toISOString() } }]
    }
  ]
});

describe("SamlSignInService.findLoginConfig", () => {
  test("should find the config by the verified domain and return it decrypted with the ACS URL", async () => {
    // Setup
    const { service, seedConfig } = arrange();
    const config = await seedConfig();

    // Action
    const view = await service.findLoginConfig({ type: "domain", domain: "example.com" });

    // Assert
    expect(view).toMatchObject({
      id: config.id,
      orgId: ORG_ID,
      isActive: true,
      entryPoint: "https://idp.example.com/sso",
      issuer: "https://idp.example.com",
      cert: "-----BEGIN CERTIFICATE-----",
      acsUrl: `${SITE_URL}/api/v1/sso/saml2/${config.id}`,
      spEntityId: SITE_URL
    });
  });

  test("should refuse a domain no org has verified", async () => {
    // Setup
    const { service, seedConfig } = arrange();
    await seedConfig();

    // Action
    const result = service.findLoginConfig({ type: "domain", domain: "other.com" });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: "No verified domain found for 'other.com'" })
    );
  });

  test("should refuse an org slug that names no root org", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const result = service.findLoginConfig({ type: "orgSlug", orgSlug: "missing" });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: "Organization with slug 'missing' not found" })
    );
  });

  test("should find the active config of the org a slug names", async () => {
    // Setup
    const { service, seedConfig, organizations } = arrange();
    const config = await seedConfig();
    organizations.rootSlugs.set("acme", ORG_ID);

    // Action
    const view = await service.findLoginConfig({ type: "orgSlug", orgSlug: "acme" });

    // Assert
    expect(view.id).toBe(config.id);
  });

  test("should not find an inactive config by domain or slug", async () => {
    // Setup
    const { service, seedConfig, organizations } = arrange();
    await seedConfig({ isActive: false });
    organizations.rootSlugs.set("acme", ORG_ID);

    // Action
    const byDomain = service.findLoginConfig({ type: "domain", domain: "example.com" });
    const bySlug = service.findLoginConfig({ type: "orgSlug", orgSlug: "acme" });

    // Assert
    await expect(byDomain).rejects.toThrow(new EntityNotFoundError({ message: "Failed to find SSO data" }));
    await expect(bySlug).rejects.toThrow(new EntityNotFoundError({ message: "Failed to find SSO data" }));
  });

  test("should return an inactive config found by its ID for the caller to refuse", async () => {
    // Setup
    const { service, seedConfig } = arrange();
    const config = await seedConfig({ isActive: false });

    // Action
    const view = await service.findLoginConfig({ type: "ssoId", id: config.id });

    // Assert
    expect(view).toMatchObject({ id: config.id, isActive: false });
  });

  test("should refuse an unknown config ID", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const result = service.findLoginConfig({ type: "ssoId", id: "missing" });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Failed to find SSO data" }));
  });

  test("should map a config ID from the old database to the current one", async () => {
    // Setup
    const { service, samlConfigStore } = arrange();
    const findById = vi.spyOn(samlConfigStore, "findById");

    // Action
    const result = service.findLoginConfig({ type: "ssoId", id: "64c81ff7905fadcfead01e9a" });

    // Assert
    await expect(result).rejects.toThrow(EntityNotFoundError);
    expect(findById).toHaveBeenCalledWith("0978bcbe-8f94-4d95-8600-009787262613");
  });
});

describe("SamlSignInService.consumeAssertion", () => {
  const validAssertion = () => assertionFor({ id: "assertion-1", notOnOrAfter: new Date(Date.now() + 5 * 60 * 1000) });

  test("should claim the assertion for the config until it stops being accepted", async () => {
    // Setup
    const { service, replayCache } = arrange();

    // Action
    await service.consumeAssertion({ samlConfigId: "config-1", parsedAssertion: validAssertion() });

    // Assert
    expect(replayCache.claims).toEqual([
      { samlConfigId: "config-1", assertionId: "assertion-1", ttlSeconds: expect.any(Number) as number }
    ]);
    expect(replayCache.claims[0].ttlSeconds).toBeGreaterThan(5 * 60);
  });

  test("should refuse a second use of the same assertion", async () => {
    // Setup
    const { service } = arrange();
    await service.consumeAssertion({ samlConfigId: "config-1", parsedAssertion: validAssertion() });

    // Action
    const result = service.consumeAssertion({ samlConfigId: "config-1", parsedAssertion: validAssertion() });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "This SAML response was already used. Sign in again through your identity provider."
      })
    );
  });

  test("should let another config claim an assertion with the same ID", async () => {
    // Setup
    const { service } = arrange();
    await service.consumeAssertion({ samlConfigId: "config-1", parsedAssertion: validAssertion() });

    // Action
    const result = service.consumeAssertion({ samlConfigId: "config-2", parsedAssertion: validAssertion() });

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("should refuse an assertion without an ID before claiming anything", async () => {
    // Setup
    const { service, replayCache } = arrange();

    // Action
    const result = service.consumeAssertion({
      samlConfigId: "config-1",
      parsedAssertion: assertionFor({ notOnOrAfter: new Date(Date.now() + 60_000) })
    });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    expect(replayCache.claims).toEqual([]);
  });

  test("should refuse an assertion that has already expired", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const result = service.consumeAssertion({
      samlConfigId: "config-1",
      parsedAssertion: assertionFor({ id: "assertion-1", notOnOrAfter: new Date(Date.now() - 10 * 60 * 1000) })
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "This SAML response has expired. Sign in again through your identity provider."
      })
    );
  });
});

describe("SamlSignInService.signIn", () => {
  test("should refuse when the instance disabled SAML login", async () => {
    // Setup
    const { service, accounts } = arrange({ enabledLoginMethods: [LoginMethod.EMAIL] });

    // Action
    const result = service.signIn(signInInput());

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({ message: "Login with SAML is disabled by administrator." })
    );
    expect(accounts.found).toEqual([]);
  });

  test("should refuse an address on a domain the org does not own before looking up any account", async () => {
    // Setup
    const { service, accounts } = arrange();

    // Action
    const result = service.signIn(signInInput({ email: "alice@other.com" }));

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: UNOWNED_DOMAIN_MESSAGE }));
    expect(accounts.found).toEqual([]);
    expect(accounts.resolved).toEqual([]);
  });

  test("should refuse an address with no domain", async () => {
    // Setup
    const { service, accounts } = arrange();

    // Action
    const result = service.signIn(signInInput({ email: "alice" }));

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Invalid email address" }));
    expect(accounts.found).toEqual([]);
  });

  test("should refuse when the existing alias points at an account stored under another org's domain", async () => {
    // Setup
    const { service, accounts } = arrange();
    accounts.account = {
      user: { id: "user-9", username: "alice@other.com" },
      alias: { id: "alias-9" },
      isStale: false
    } as never;

    // Action
    const result = service.signIn(signInInput());

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: UNOWNED_DOMAIN_MESSAGE }));
    expect(accounts.resolved).toEqual([]);
    expect(accounts.signedIn).toEqual([]);
  });

  test("should refuse an org that is not a root org", async () => {
    // Setup
    const { service, organizations, accounts } = arrange();
    organizations.setRoot(ORG_ID, "root-org");

    // Action
    const result = service.signIn(signInInput());

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Organization with ID '${ORG_ID}' not found` })
    );
    expect(accounts.resolved).toEqual([]);
  });

  test.each([
    { authEnforced: true, trusted: true },
    { authEnforced: false, trusted: false }
  ])(
    "should pass the IdP as authoritative for the mailbox only when SSO is enforced and the domain is owned (enforced: $authEnforced)",
    async ({ authEnforced, trusted }) => {
      // Setup
      const { service, accounts } = arrange({ authEnforced });

      // Action
      await service.signIn(signInInput());

      // Assert
      expect(accounts.resolved[0].mailboxTrust).toBe(trusted);
      expect(accounts.signedIn[0].markVerified).toBe(trusted);
      expect(accounts.signedIn[0].profileSync).toEqual(
        trusted ? { orgId: ORG_ID, firstName: "Alice", lastName: "Smith" } : undefined
      );
    }
  );

  test.each([
    { isCloud: false, verified: true },
    { isCloud: true, verified: false }
  ])(
    "should verify the account without a code when the org trusts the IdP's emails, except on Infisical Cloud (cloud: $isCloud)",
    async ({ isCloud, verified }) => {
      // Setup
      const { service, accounts } = arrange({ trustSsoEmails: true, isCloud });

      // Action
      await service.signIn(signInInput());

      // Assert
      expect(accounts.resolved[0].mailboxTrust).toBe(verified);
      expect(accounts.signedIn[0].markVerified).toBe(verified);
      expect(accounts.signedIn[0].profileSync).toBeUndefined();
    }
  );

  test("should hand the port the sanitized address and the SAML alias, then admit the user as invited", async () => {
    // Setup
    const { service, accounts, orgMemberships } = arrange();
    const metadata = [{ key: "department", value: "eng" }];

    // Action
    await service.signIn(signInInput({ metadata }));

    // Assert
    expect(accounts.found).toEqual([
      { ref: { aliasType: UserAliasType.SAML, externalId: "ext-1", orgId: ORG_ID }, email: "alice@example.com" }
    ]);
    expect(accounts.resolved[0]).toMatchObject({ email: "alice@example.com", skipWritesWhenStale: true });
    expect(orgMemberships.added).toEqual([
      {
        orgId: ORG_ID,
        users: [{ userId: "user-1", inviteEmail: "alice@example.com" }],
        status: OrgMembershipStatus.Invited,
        refuseInactive: true,
        seatCheckVia: UserAliasType.SAML,
        attributes: metadata
      }
    ]);
    expect(accounts.signedIn[0]).toMatchObject({ authMethod: AuthMethod.GOOGLE_SAML, requireAcceptedAccount: true });
  });

  test("should record the config's last use and sync seats", async () => {
    // Setup
    const { service, seedConfig, samlConfigStore, usageMetering } = arrange();
    const config = await seedConfig();
    const findByOrgId = vi.spyOn(samlConfigStore, "findByOrgId");

    // Action
    await service.signIn(signInInput());

    // Assert
    expect(findByOrgId).toHaveBeenCalledWith(ORG_ID, { readFrom: ReadFrom.Primary });
    expect((await samlConfigStore.findByOrgId(ORG_ID))?.lastUsed).toBeInstanceOf(Date);
    expect((await samlConfigStore.findById(config.id))?.hasBeenUsed).toBe(true);
    expect(usageMetering.seatSyncs).toEqual([ORG_ID]);
  });

  test("should report the new account for the caller's telemetry", async () => {
    // Setup
    const { service, accounts } = arrange();
    accounts.resolution = { isNewUser: true };

    // Action
    const session = await service.signIn(signInInput());

    // Assert
    expect(session).toMatchObject({
      userId: "user-1",
      orgId: ORG_ID,
      newUser: { username: "alice@example.com", email: "alice@example.com" }
    });
  });

  test("should carry the resolution's audits on the error of a failed session", async () => {
    // Setup
    const { service, accounts } = arrange();
    const audit = { orgId: ORG_ID, event: { type: "audit" } };
    accounts.resolution = { audits: [audit] };
    accounts.signInFailure = new Error("session refused");

    // Action
    const error = await service.signIn(signInInput()).catch((caught: unknown) => caught);

    // Assert
    expect((error as Error).message).toBe("session refused");
    expect(signInAuditsOf(error)).toEqual([audit]);
  });

  describe("group sync", () => {
    const groupsMetadata = (value: string) => [{ key: "groups", value }];
    const group = (name: string, orgId = ORG_ID) =>
      Group.restore({ id: `g-${name}`, name, slug: name, orgId, createdAt: new Date(0), updatedAt: new Date(0) });
    const orgGroup = (name: string, orgId = ORG_ID) => ({ group: group(name, orgId), role: "member", roleId: null });

    test("should make the user's groups the ones the assertion names, reading from the primary", async () => {
      // Setup
      const { service, seedConfig, accounts, memberships, groupManagementService, groupService } = arrange();
      await seedConfig({ enableGroupSync: true });
      groupManagementService.listOrgGroups.mockResolvedValue([
        orgGroup("eng"),
        orgGroup("ops"),
        orgGroup("other", "elsewhere")
      ]);
      groupService.findUserGroupsInOrg.mockResolvedValue([group("ops")]);
      accounts.resolution = { user: { id: "user-7", username: "alice@example.com" } };

      // Action
      await service.signIn(signInInput({ metadata: groupsMetadata(JSON.stringify(["eng"])) }));

      // Assert
      expect(groupManagementService.listOrgGroups).toHaveBeenCalledWith(ORG_ID, { readFrom: ReadFrom.Primary });
      expect(groupService.findUserGroupsInOrg).toHaveBeenCalledWith(
        { orgId: ORG_ID, userId: "user-7" },
        { readFrom: ReadFrom.Primary }
      );
      expect(memberships.added).toEqual([
        {
          tx: memberships.transactions[0],
          change: {
            group: { id: "g-eng", orgId: ORG_ID, rootOrgId: ORG_ID, slug: "eng" },
            userIds: ["user-7"],
            strict: false
          }
        }
      ]);
      expect(memberships.removed).toEqual([
        {
          tx: memberships.transactions[0],
          change: {
            group: { id: "g-ops", orgId: ORG_ID, rootOrgId: ORG_ID, slug: "ops" },
            userIds: ["user-7"],
            strict: false
          }
        }
      ]);
      expect(memberships.transactions).toHaveLength(1);
    });

    test("should create a group with no org access for a name the org does not have yet", async () => {
      // Setup
      const { service, seedConfig, memberships, groupManagementService } = arrange();
      await seedConfig({ enableGroupSync: true });

      // Action
      await service.signIn(signInInput({ metadata: groupsMetadata("New Team, ops") }));

      // Assert
      expect(groupManagementService.createGroup).toHaveBeenCalledWith({
        orgId: ORG_ID,
        name: "New Team",
        slug: expect.stringMatching(/^new-team-\d+$/) as string,
        role: { slug: OrgMembershipRole.NoAccess, customRoleId: null }
      });
      expect(memberships.added.map(({ change }) => change.group.id)).toEqual(["new-New Team", "new-ops"]);
    });

    test("should remove the user from every group when the assertion names none", async () => {
      // Setup
      const { service, seedConfig, memberships, groupManagementService, groupService } = arrange();
      await seedConfig({ enableGroupSync: true });
      groupManagementService.listOrgGroups.mockResolvedValue([orgGroup("ops")]);
      groupService.findUserGroupsInOrg.mockResolvedValue([group("ops")]);

      // Action
      await service.signIn(signInInput({ metadata: [{ key: "department", value: "eng" }] }));

      // Assert
      expect(memberships.removed.map(({ change }) => change.group.id)).toEqual(["g-ops"]);
    });

    test.each([
      { name: "the config does not sync groups", enableGroupSync: false, plan: true, stale: false, metadata: true },
      { name: "the plan has no Groups", enableGroupSync: true, plan: false, stale: false, metadata: true },
      { name: "the alias is stale", enableGroupSync: true, plan: true, stale: true, metadata: true },
      { name: "the assertion carries no attributes", enableGroupSync: true, plan: true, stale: false, metadata: false }
    ])("should not sync groups when $name", async ({ enableGroupSync, plan, stale, metadata }) => {
      // Setup
      const { service, seedConfig, accounts, memberships, groupManagementService, groupService } = arrange({
        groups: plan
      });
      await seedConfig({ enableGroupSync });
      accounts.resolution = { isStale: stale };

      // Action
      await service.signIn(signInInput({ metadata: metadata ? groupsMetadata('["eng"]') : undefined }));

      // Assert
      expect(groupManagementService.listOrgGroups).not.toHaveBeenCalled();
      expect(groupService.findUserGroupsInOrg).not.toHaveBeenCalled();
      expect(groupManagementService.createGroup).not.toHaveBeenCalled();
      expect(memberships.added).toEqual([]);
      expect(memberships.removed).toEqual([]);
    });
  });
});
