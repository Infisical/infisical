import { Issuer } from "openid-client";

import { OrgMembershipStatus } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { Group } from "@app/domains/platform/access-control/ce/module";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { LoginMethod } from "@app/domains/platform/instance-config-core/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { FakeOrgUserMembershipService } from "@app/domains/platform/organizations/ce/testing/fake-org-user-membership-service";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { signInAuditsOf, UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { InMemoryOrgSsoSettingsStore } from "../../../ce/testing/in-memory-org-sso-settings-store";
import { OidcConfig } from "../../models/oidc-config";
import { OIDCConfigurationType } from "../../models/sso-config-fields";
import {
  FakeFederatedAccountService,
  FakeUserGroupMemberships,
  FakeVerifiedEmailDomains
} from "../../testing/fake-sign-in-collaborators";
import { InMemoryOidcConfigStore } from "../../testing/in-memory-oidc-config-store";
import { oidcSettings } from "../../testing/oidc-config-store-contract";
import { SsoSignInFlow } from "../helpers/sso-sign-in";
import { OidcSignInService, TOidcSignInInput } from "./service";

const ORG_ID = "6f1c9d3e-3b7a-4d2e-9a51-0c2f4b8e7a10";
const ROOT_ORG_ID = "0b7e5c52-7c1d-4f43-8a0e-5d9f3a6b1c22";
const SITE_URL = "https://app.example.com";

const UNOWNED_DOMAIN_MESSAGE =
  "The email you attempted to login in with is not a part of the accepted domains of the selected organization. Please consult with your organization admin for further assistance.";

const arrange = ({
  authEnforced = false,
  enabledLoginMethods,
  trustSsoEmails = false,
  isCloud = false
}: { authEnforced?: boolean; enabledLoginMethods?: string[]; trustSsoEmails?: boolean; isCloud?: boolean } = {}) => {
  const kms = new FakeKmsCore();
  const oidcConfigStore = new InMemoryOidcConfigStore();
  const organizations = new FakeOrganizationsService();
  const orgSsoSettingsStore = new InMemoryOrgSsoSettingsStore();
  orgSsoSettingsStore.addOrg(ORG_ID, { authEnforced, trustSsoEmails });
  const usageMetering = new FakeUsageMeteringService();
  const verifiedEmailDomains = new FakeVerifiedEmailDomains().own(ORG_ID, "example.com");
  const accounts = new FakeFederatedAccountService();
  const orgMemberships = new FakeOrgUserMembershipService();
  const memberships = new FakeUserGroupMemberships();
  const groupManagementService = { listOrgGroups: vi.fn().mockResolvedValue([]) };
  const groupService = { findUserGroupsInOrg: vi.fn().mockResolvedValue([]) };
  const orgPermissionService = { getOrgPermission: vi.fn().mockResolvedValue(undefined) };
  const oidcClient = {
    discoverIssuer: vi.fn(
      async (url: string) =>
        new Issuer({ issuer: "https://idp.example.com", code_challenge_methods_supported: ["S256"], url } as never)
    ),
    secureIssuer: vi.fn().mockResolvedValue(undefined),
    createClient: vi.fn((issuer: Issuer, metadata: unknown) => ({ issuer, metadata }) as never)
  };

  const service = new OidcSignInService(
    oidcConfigStore,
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
    orgPermissionService as never,
    verifiedEmailDomains,
    kms.kmsDataKeyService,
    groupManagementService as never,
    groupService as never,
    memberships,
    oidcClient,
    SITE_URL
  );

  const encryptFor = async (value: string) => {
    const { encryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: ORG_ID
    });
    return encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
  };

  const seedConfig = async (overrides: Partial<Parameters<typeof oidcSettings>[0]> = {}) =>
    oidcConfigStore.insert(
      OidcConfig.create({
        orgId: ORG_ID,
        ...oidcSettings({
          encryptedOidcClientId: await encryptFor("client-id"),
          encryptedOidcClientSecret: await encryptFor("client-secret"),
          ...overrides
        })
      })
    );

  return {
    service,
    orgMemberships,
    oidcConfigStore,
    organizations,
    verifiedEmailDomains,
    accounts,
    memberships,
    groupManagementService,
    groupService,
    usageMetering,
    oidcClient,
    orgPermissionService,
    seedConfig
  };
};

const signInInput = (overrides: Partial<TOidcSignInInput> = {}): TOidcSignInInput => ({
  externalId: "ext-1",
  email: "Alice@Example.com",
  firstName: "Alice",
  lastName: "Smith",
  orgId: ORG_ID,
  ip: "127.0.0.1",
  userAgent: "test",
  ...overrides
});

const LOGIN_REFUSED = new PermissionDeniedError({ message: "Failed to authenticate with OIDC SSO" });

describe("OidcSignInService.buildLoginClient", () => {
  test("should build the client from the discovery document with the decrypted credentials", async () => {
    // Setup
    const { service, seedConfig, oidcClient } = arrange();
    await seedConfig({ allowedEmailDomains: "example.com", manageGroupMemberships: true, mfaAmrValues: ["mfa"] });

    // Action
    const login = await service.buildLoginClient({ identifier: "example.com", identifierType: "domain" });

    // Assert
    expect(oidcClient.discoverIssuer).toHaveBeenCalledWith(
      "https://idp.example.com/.well-known/openid-configuration",
      expect.any(String)
    );
    expect(oidcClient.secureIssuer).toHaveBeenCalledTimes(1);
    expect(oidcClient.createClient).toHaveBeenCalledWith(expect.any(Issuer), {
      client_id: "client-id",
      client_secret: "client-secret",
      redirect_uris: [`${SITE_URL}/api/v1/sso/oidc/callback`],
      id_token_signed_response_alg: "RS256"
    });
    expect(login).toMatchObject({
      supportsPKCE: true,
      org: { id: ORG_ID, name: `org ${ORG_ID}` },
      settings: {
        manageGroupMemberships: true,
        mfaClaimName: "amr",
        mfaAmrValues: ["mfa"]
      }
    });
    expect(login.settings.allowsEmail("alice@example.com")).toBe(true);
    expect(login.settings.allowsEmail("alice@other.com")).toBe(false);
  });

  test("should hand the router the config's groups claim and scopes", async () => {
    // Setup
    const { service, seedConfig } = arrange();
    await seedConfig({ groupsClaimName: "memberof", additionalScopes: ["groups"] });

    // Action
    const login = await service.buildLoginClient({ identifier: "example.com", identifierType: "domain" });

    // Assert
    expect(login.settings).toMatchObject({ groupsClaimName: "memberof", scope: "profile email openid groups" });
  });

  test("should not offer PKCE when the issuer does not list S256", async () => {
    // Setup
    const { service, seedConfig, oidcClient } = arrange();
    await seedConfig();
    oidcClient.discoverIssuer.mockResolvedValue(new Issuer({ issuer: "https://idp.example.com" }));

    // Action
    const login = await service.buildLoginClient({ identifier: "example.com", identifierType: "domain" });

    // Assert
    expect(login.supportsPKCE).toBe(false);
  });

  test("should build the issuer from the configured endpoints without discovery", async () => {
    // Setup
    const { service, seedConfig, oidcClient, organizations } = arrange();
    await seedConfig({
      configurationType: OIDCConfigurationType.CUSTOM,
      discoveryURL: null,
      issuer: "https://idp.example.com",
      authorizationEndpoint: "https://idp.example.com/authorize",
      jwksUri: "https://idp.example.com/jwks",
      tokenEndpoint: "https://idp.example.com/token",
      userinfoEndpoint: "https://idp.example.com/userinfo"
    });
    organizations.rootSlugs.set("acme", ORG_ID);

    // Action
    await service.buildLoginClient({ identifier: "acme", identifierType: "orgSlug" });

    // Assert
    expect(oidcClient.discoverIssuer).not.toHaveBeenCalled();
    expect(oidcClient.secureIssuer).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ token_endpoint: "https://idp.example.com/token" }) as unknown
      })
    );
  });

  test("should refuse a domain no org has verified", async () => {
    // Setup
    const { service, seedConfig } = arrange();
    await seedConfig();

    // Action
    const result = service.buildLoginClient({ identifier: "other.com", identifierType: "domain" });

    // Assert
    await expect(result).rejects.toThrow(LOGIN_REFUSED);
  });

  test("should refuse a slug that names no root org", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const result = service.buildLoginClient({ identifier: "missing", identifierType: "orgSlug" });

    // Assert
    await expect(result).rejects.toThrow(LOGIN_REFUSED);
  });

  test("should answer not found for an org with no config", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const result = service.buildLoginClient({ identifier: "example.com", identifierType: "domain" });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Failed to find OIDC SSO data" }));
  });

  test("should refuse an inactive config", async () => {
    // Setup
    const { service, seedConfig, oidcClient } = arrange();
    await seedConfig({ isActive: false });

    // Action
    const result = service.buildLoginClient({ identifier: "example.com", identifierType: "domain" });

    // Assert
    await expect(result).rejects.toThrow(LOGIN_REFUSED);
    expect(oidcClient.discoverIssuer).not.toHaveBeenCalled();
  });

  test("should refuse when the org itself is missing", async () => {
    // Setup
    const { service, seedConfig, organizations } = arrange();
    await seedConfig();
    organizations.missing.add(ORG_ID);

    // Action
    const result = service.buildLoginClient({ identifier: "example.com", identifierType: "domain" });

    // Assert
    await expect(result).rejects.toThrow(LOGIN_REFUSED);
  });

  test("should refuse a discovery config with no discovery URL", async () => {
    // Setup
    const { service, seedConfig } = arrange();
    await seedConfig({ discoveryURL: null });

    // Action
    const result = service.buildLoginClient({ identifier: "example.com", identifierType: "domain" });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "OIDC not configured correctly" }));
  });

  test("should refuse a custom config that lacks an endpoint", async () => {
    // Setup
    const { service, seedConfig } = arrange();
    await seedConfig({
      configurationType: OIDCConfigurationType.CUSTOM,
      discoveryURL: null,
      issuer: "https://idp.example.com",
      authorizationEndpoint: "https://idp.example.com/authorize"
    });

    // Action
    const result = service.buildLoginClient({ identifier: "example.com", identifierType: "domain" });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "OIDC not configured correctly" }));
  });
});

describe("OidcSignInService.signIn", () => {
  test("should refuse when the instance disabled OIDC login", async () => {
    // Setup
    const { service, accounts } = arrange({ enabledLoginMethods: [LoginMethod.EMAIL] });

    // Action
    const result = service.signIn(signInInput());

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({ message: "Login with OIDC is disabled by administrator." })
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
    organizations.setRoot(ORG_ID, ROOT_ORG_ID);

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

  test("should hand the port the sanitized address and the OIDC alias, then admit the user as invited", async () => {
    // Setup
    const { service, accounts, orgMemberships } = arrange();

    // Action
    await service.signIn(signInInput({ callbackPort: "8080" }));

    // Assert
    expect(accounts.found).toEqual([
      { ref: { aliasType: UserAliasType.OIDC, externalId: "ext-1", orgId: ORG_ID }, email: "alice@example.com" }
    ]);
    expect(accounts.resolved[0]).toMatchObject({
      email: "alice@example.com",
      adoptPlaceholder: { orgId: ORG_ID, rootOrgId: ORG_ID },
      skipWritesWhenStale: true
    });
    expect(orgMemberships.added).toEqual([
      {
        orgId: ORG_ID,
        users: [{ userId: "user-1", inviteEmail: "alice@example.com" }],
        status: OrgMembershipStatus.Invited,
        refuseInactive: true,
        seatCheckVia: UserAliasType.OIDC
      }
    ]);
    expect(accounts.signedIn[0]).toMatchObject({
      authMethod: AuthMethod.OIDC,
      requireAcceptedAccount: true,
      callbackPort: 8080
    });
  });

  test("should not invite an address that already has an alias", async () => {
    // Setup
    const { service, accounts, orgMemberships } = arrange();
    accounts.account = {
      user: { id: "user-9", username: "alice@example.com" },
      alias: { id: "alias-9" },
      isStale: false
    } as never;

    // Action
    await service.signIn(signInInput());

    // Assert
    expect(accounts.resolved[0]).toMatchObject({ expectedAliasId: "alias-9" });
    expect(orgMemberships.added[0].users).toEqual([{ userId: "user-1", inviteEmail: undefined }]);
  });

  test("should send a code and leave the account unverified without enforcement or trust", async () => {
    // Setup
    const { service, accounts } = arrange();

    // Action
    await service.signIn(signInInput());

    // Assert
    expect(accounts.resolved[0]).toMatchObject({ mailboxTrust: false });
    expect(accounts.signedIn[0]).toMatchObject({ markVerified: false, profileSync: undefined });
  });

  test("should verify the account without a code when the org trusts the IdP's emails, without syncing the profile", async () => {
    // Setup
    const { service, accounts } = arrange({ trustSsoEmails: true });

    // Action
    await service.signIn(signInInput());

    // Assert
    expect(accounts.resolved[0]).toMatchObject({ mailboxTrust: true });
    expect(accounts.signedIn[0]).toMatchObject({ markVerified: true, profileSync: undefined });
  });

  test.each([
    { emailVerified: true, trusted: true },
    { emailVerified: undefined, trusted: true },
    { emailVerified: false, trusted: false }
  ])(
    "should apply the org's trust only when the IdP doesn't mark the email unverified (email_verified $emailVerified)",
    async ({ emailVerified, trusted }) => {
      // Setup
      const { service, accounts } = arrange({ trustSsoEmails: true });

      // Action
      await service.signIn(signInInput({ emailVerified }));

      // Assert
      expect(accounts.resolved[0]).toMatchObject({ mailboxTrust: trusted });
      expect(accounts.signedIn[0]).toMatchObject({ markVerified: trusted });
    }
  );

  test("should send a code on Infisical Cloud even when the org's row trusts the IdP's emails", async () => {
    // Setup
    const { service, accounts } = arrange({ trustSsoEmails: true, isCloud: true });

    // Action
    await service.signIn(signInInput());

    // Assert
    expect(accounts.resolved[0]).toMatchObject({ mailboxTrust: false });
    expect(accounts.signedIn[0]).toMatchObject({ markVerified: false });
  });

  test("should verify the account and sync the profile when the org enforces SSO", async () => {
    // Setup
    const { service, accounts } = arrange({ authEnforced: true });

    // Action
    await service.signIn(signInInput());

    // Assert
    expect(accounts.resolved[0]).toMatchObject({ mailboxTrust: true });
    expect(accounts.signedIn[0]).toMatchObject({
      markVerified: true,
      profileSync: { orgId: ORG_ID, firstName: "Alice", lastName: "Smith" }
    });
  });

  test("should record the config's last use from the primary and sync seats", async () => {
    // Setup
    const { service, seedConfig, oidcConfigStore, usageMetering } = arrange();
    await seedConfig();
    const findByOrgId = vi.spyOn(oidcConfigStore, "findByOrgId");

    // Action
    await service.signIn(signInInput());

    // Assert
    expect(findByOrgId).toHaveBeenCalledWith(ORG_ID, { readFrom: ReadFrom.Primary });
    expect((await oidcConfigStore.findByOrgId(ORG_ID))?.hasBeenUsed).toBe(true);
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
      newUser: { username: "alice@example.com", email: "alice@example.com" }
    });
  });

  test("should carry the audits on the error of a failed session", async () => {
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

  describe("group memberships", () => {
    const group = (id: string, name: string) =>
      Group.restore({
        id,
        name,
        slug: name.toLowerCase(),
        orgId: ORG_ID,
        createdAt: new Date(0),
        updatedAt: new Date(0)
      });
    const orgGroup = (id: string, name: string) => ({ group: group(id, name), role: "member", roleId: null });

    test("should compute the changes from the IdP groups, reading from the primary and changing strictly", async () => {
      // Setup
      const { service, accounts, memberships, groupManagementService, groupService } = arrange();
      groupManagementService.listOrgGroups.mockResolvedValue([
        orgGroup("g-eng", "Engineering"),
        orgGroup("g-ops", "ops"),
        orgGroup("g-sales", "sales")
      ]);
      groupService.findUserGroupsInOrg.mockResolvedValue([group("g-ops", "ops")]);
      accounts.resolution = { user: { id: "user-7", username: "alice@example.com", email: "alice@example.com" } };

      // Action
      const session = await service.signIn(
        signInInput({ manageGroupMemberships: true, groups: ["engineering", "unknown"] })
      );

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
            group: { id: "g-eng", orgId: ORG_ID, rootOrgId: ORG_ID, slug: "engineering" },
            userIds: ["user-7"],
            strict: true
          }
        }
      ]);
      expect(memberships.removed).toEqual([
        {
          tx: memberships.transactions[1],
          change: {
            group: { id: "g-ops", orgId: ORG_ID, rootOrgId: ORG_ID, slug: "ops" },
            userIds: ["user-7"],
            strict: true
          }
        }
      ]);
      expect(memberships.transactions).toHaveLength(2);
      expect(session.audits).toEqual([
        {
          orgId: ORG_ID,
          principal: null,
          actor: { type: ActorType.PLATFORM, metadata: {} },
          event: {
            type: EventType.OIDC_GROUP_MEMBERSHIP_MAPPING_ASSIGN_USER,
            metadata: {
              userId: "user-7",
              userEmail: "alice@example.com",
              assignedToGroups: [{ id: "g-eng", name: "Engineering" }],
              userGroupsClaim: ["engineering", "unknown"]
            }
          }
        },
        {
          orgId: ORG_ID,
          principal: null,
          actor: { type: ActorType.PLATFORM, metadata: {} },
          event: {
            type: EventType.OIDC_GROUP_MEMBERSHIP_MAPPING_REMOVE_USER,
            metadata: {
              userId: "user-7",
              userEmail: "alice@example.com",
              removedFromGroups: [{ id: "g-ops", name: "ops" }],
              userGroupsClaim: ["engineering", "unknown"]
            }
          }
        }
      ]);
    });

    test("should change nothing and add no audits when the memberships already match", async () => {
      // Setup
      const { service, memberships, groupManagementService, groupService } = arrange();
      groupManagementService.listOrgGroups.mockResolvedValue([orgGroup("g-ops", "ops")]);
      groupService.findUserGroupsInOrg.mockResolvedValue([group("g-ops", "ops")]);

      // Action
      const session = await service.signIn(signInInput({ manageGroupMemberships: true, groups: ["OPS"] }));

      // Assert
      expect(memberships.added).toEqual([]);
      expect(memberships.removed).toEqual([]);
      expect(session.audits).toEqual([]);
    });

    test("should keep the audits of the changes already made when a later step fails", async () => {
      // Setup
      const { service, accounts, groupManagementService } = arrange();
      groupManagementService.listOrgGroups.mockResolvedValue([orgGroup("g-eng", "eng")]);
      accounts.signInFailure = new Error("session refused");

      // Action
      const error = await service
        .signIn(signInInput({ manageGroupMemberships: true, groups: ["eng"] }))
        .catch((caught: unknown) => caught);

      // Assert
      expect(signInAuditsOf(error).map(({ event }) => event.type)).toEqual([
        EventType.OIDC_GROUP_MEMBERSHIP_MAPPING_ASSIGN_USER
      ]);
    });

    test.each([
      { name: "the config does not manage memberships (false)", manage: false, stale: false },
      { name: "the config does not manage memberships (unset)", manage: undefined, stale: false },
      { name: "the alias is stale", manage: true, stale: true }
    ])("should not sync groups when $name", async ({ manage, stale }) => {
      // Setup
      const { service, accounts, memberships, groupManagementService, groupService } = arrange();
      accounts.resolution = { isStale: stale };

      // Action
      await service.signIn(signInInput({ manageGroupMemberships: manage, groups: ["eng"] }));

      // Assert
      expect(groupManagementService.listOrgGroups).not.toHaveBeenCalled();
      expect(groupService.findUserGroupsInOrg).not.toHaveBeenCalled();
      expect(memberships.added).toEqual([]);
      expect(memberships.removed).toEqual([]);
    });
  });
});

describe("OidcSignInService.isManageGroupMembershipsEnabled", () => {
  const actor = { principal: { id: "user-1" }, org: { id: ORG_ID, rootOrgId: ORG_ID } } as never;

  test("should say whether the org's active config manages memberships, after checking the actor belongs to the org", async () => {
    // Setup
    const { service, seedConfig, orgPermissionService } = arrange();
    await seedConfig({ manageGroupMemberships: true });

    // Action
    const enabled = await service.isManageGroupMembershipsEnabled({ actor, orgId: ORG_ID });

    // Assert
    expect(enabled).toBe(true);
    expect(orgPermissionService.getOrgPermission).toHaveBeenCalledWith(
      expect.objectContaining({ actor, orgId: ORG_ID })
    );
  });

  test.each([
    { name: "no config", seed: false, overrides: {} },
    { name: "an inactive config", seed: true, overrides: { isActive: false, manageGroupMemberships: true } },
    { name: "a config that does not manage memberships", seed: true, overrides: { manageGroupMemberships: false } }
  ])("should say no for $name", async ({ seed, overrides }) => {
    // Setup
    const { service, seedConfig } = arrange();
    if (seed) await seedConfig(overrides);

    // Action
    const enabled = await service.isManageGroupMembershipsEnabled({ actor, orgId: ORG_ID });

    // Assert
    expect(enabled).toBe(false);
  });

  test("should refuse an actor the org permission check refuses without reading the config", async () => {
    // Setup
    const { service, seedConfig, orgPermissionService, oidcConfigStore } = arrange();
    await seedConfig({ manageGroupMemberships: true });
    orgPermissionService.getOrgPermission.mockRejectedValue(new PermissionDeniedError({ message: "no" }));
    const findActiveByOrgId = vi.spyOn(oidcConfigStore, "findActiveByOrgId");

    // Action
    const result = service.isManageGroupMembershipsEnabled({ actor, orgId: ORG_ID });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(findActiveByOrgId).not.toHaveBeenCalled();
  });
});
