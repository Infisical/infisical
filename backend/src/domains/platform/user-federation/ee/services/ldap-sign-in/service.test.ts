import { OrgMembershipStatus } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { Group } from "@app/domains/platform/access-control/ce/module";
import { LoginMethod } from "@app/domains/platform/instance-config-core/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { FakeOrgUserMembershipService } from "@app/domains/platform/organizations/ce/testing/fake-org-user-membership-service";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { signInAuditsOf, UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { InMemoryOrgSsoSettingsStore } from "../../../ce/testing/in-memory-org-sso-settings-store";
import { LdapConfig } from "../../models/ldap-config";
import { LdapGroupMap } from "../../models/ldap-group-map";
import {
  FakeFederatedAccountService,
  FakeUserGroupMemberships,
  FakeVerifiedEmailDomains
} from "../../testing/fake-sign-in-collaborators";
import { InMemoryLdapConfigStore } from "../../testing/in-memory-ldap-config-store";
import { InMemoryLdapGroupMapStore } from "../../testing/in-memory-ldap-group-map-store";
import { ldapSettings } from "../../testing/ldap-config-store-contract";
import { SsoSignInFlow } from "../helpers/sso-sign-in";
import { LdapSignInService, TLdapLoginConfig, TLdapSignInInput } from "./service";

const ORG_ID = "6f1c9d3e-3b7a-4d2e-9a51-0c2f4b8e7a10";
const ROOT_ORG_ID = "0b7e5c52-7c1d-4f43-8a0e-5d9f3a6b1c22";
const CONFIG_ID = "9d2b6a4c-1e8f-4c37-b5a0-7f3e2d1c4b66";

const UNOWNED_DOMAIN_MESSAGE =
  "The email you attempted to login in with is not a part of the accepted domains of the selected organization. Please consult with your organization admin for further assistance.";

const arrange = ({
  authEnforced = false,
  trustLdapEmails = false,
  trustSsoEmails = false,
  enabledLoginMethods
}: {
  authEnforced?: boolean;
  trustLdapEmails?: boolean;
  trustSsoEmails?: boolean;
  enabledLoginMethods?: string[];
} = {}) => {
  const kms = new FakeKmsCore();
  const ldapConfigStore = new InMemoryLdapConfigStore();
  const ldapGroupMapStore = new InMemoryLdapGroupMapStore();
  const organizations = new FakeOrganizationsService();
  const orgSsoSettingsStore = new InMemoryOrgSsoSettingsStore();
  orgSsoSettingsStore.addOrg(ORG_ID, { authEnforced, trustSsoEmails });
  const usageMetering = new FakeUsageMeteringService();
  const verifiedEmailDomains = new FakeVerifiedEmailDomains().own(ORG_ID, "example.com");
  const accounts = new FakeFederatedAccountService();
  const orgMemberships = new FakeOrgUserMembershipService();
  const memberships = new FakeUserGroupMemberships();
  memberships.rootOrgId = ROOT_ORG_ID;
  const groupManagementService = { listOrgGroups: vi.fn().mockResolvedValue([]) };
  const groupService = { findUserGroupsInOrg: vi.fn().mockResolvedValue([]) };
  const ldapClient = {
    pinTarget: vi.fn(async (url: string, tlsOptions: unknown) => ({ url: `${url}#pinned`, tlsOptions })),
    buildTlsOptions: vi.fn(() => undefined),
    searchGroups: vi.fn().mockResolvedValue([]),
    isValidFilter: vi.fn(() => true)
  };

  const service = new LdapSignInService(
    ldapConfigStore,
    ldapGroupMapStore,
    new SsoSignInFlow(
      new FakeInstanceConfigService({ settings: { enabledLoginMethods, trustLdapEmails } }),
      verifiedEmailDomains,
      accounts,
      organizations,
      orgSsoSettingsStore,
      orgMemberships,
      usageMetering,
      { isCloud: false }
    ),
    organizations,
    kms.kmsDataKeyService,
    groupManagementService as never,
    groupService as never,
    memberships,
    ldapClient as never
  );

  const encryptFor = async (value: string) => {
    const { encryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: ORG_ID
    });
    return encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
  };

  const seedConfig = async (overrides: Partial<Parameters<typeof ldapSettings>[0]> = {}) =>
    ldapConfigStore.insert(
      LdapConfig.create({
        orgId: ORG_ID,
        ...ldapSettings({
          encryptedLdapBindDN: await encryptFor("cn=admin"),
          encryptedLdapBindPass: await encryptFor("secret"),
          encryptedLdapCaCertificate: await encryptFor("ca-pem"),
          ...overrides
        })
      })
    );

  return {
    service,
    orgMemberships,
    ldapConfigStore,
    ldapGroupMapStore,
    organizations,
    accounts,
    memberships,
    groupManagementService,
    groupService,
    usageMetering,
    ldapClient,
    seedConfig
  };
};

const loginConfig = (overrides: Partial<TLdapLoginConfig> = {}): TLdapLoginConfig => ({
  id: CONFIG_ID,
  organization: ORG_ID,
  isActive: true,
  url: "ldaps://ldap.example.com:636",
  bindDN: "cn=admin",
  bindPass: "secret",
  uniqueUserAttribute: "uid",
  searchBase: "ou=people,dc=example,dc=com",
  searchFilter: "(uid={{username}})",
  groupSearchBase: "ou=groups,dc=example,dc=com",
  groupSearchFilter: "",
  caCert: "",
  clientCertificate: "",
  clientKeyCertificate: "",
  ...overrides
});

const signInInput = (overrides: Partial<TLdapSignInInput> = {}): TLdapSignInInput => ({
  ldapConfigId: CONFIG_ID,
  externalId: "ext-1",
  firstName: "Alice",
  lastName: "Smith",
  email: "Alice@Example.com",
  orgId: ORG_ID,
  ip: "127.0.0.1",
  userAgent: "test",
  ...overrides
});

describe("LdapSignInService.bootLogin", () => {
  test("should return the decrypted config and the bind options at the address that was checked", async () => {
    // Setup
    const { service, seedConfig, organizations, ldapClient } = arrange();
    const config = await seedConfig({ searchFilter: "(sAMAccountName={{username}})", uniqueUserAttribute: "mail" });
    organizations.slugs.set("acme", { id: ORG_ID, name: "Acme", slug: "acme" });

    // Action
    const { opts, ldapConfig } = await service.bootLogin("acme");

    // Assert
    expect(ldapConfig).toMatchObject({
      id: config.id,
      organization: ORG_ID,
      isActive: true,
      bindDN: "cn=admin",
      bindPass: "secret",
      caCert: "ca-pem",
      clientCertificate: "",
      clientKeyCertificate: ""
    });
    expect(ldapClient.pinTarget).toHaveBeenCalledWith("ldaps://ldap.example.com:636", undefined);
    expect(opts).toEqual({
      server: {
        url: "ldaps://ldap.example.com:636#pinned",
        bindDN: "cn=admin",
        bindCredentials: "secret",
        uniqueUserAttribute: "mail",
        searchBase: "ou=people,dc=example,dc=com",
        searchFilter: "(sAMAccountName={{username}})"
      },
      passReqToCallback: true
    });
  });

  test("should search by uid when the config names no filter", async () => {
    // Setup
    const { service, seedConfig, organizations } = arrange();
    await seedConfig();
    organizations.slugs.set("acme", { id: ORG_ID, name: "Acme", slug: "acme" });

    // Action
    const { opts } = await service.bootLogin("acme");

    // Assert
    expect(opts.server.searchFilter).toBe("(uid={{username}})");
  });

  test("should pass the pinned TLS options to the server options", async () => {
    // Setup
    const { service, seedConfig, organizations, ldapClient } = arrange();
    await seedConfig();
    organizations.slugs.set("acme", { id: ORG_ID, name: "Acme", slug: "acme" });
    const tlsOptions = { ca: "ca-pem" };
    ldapClient.pinTarget.mockResolvedValue({ url: "ldaps://10.0.0.1:636", tlsOptions } as never);

    // Action
    const { opts } = await service.bootLogin("acme");

    // Assert
    expect(opts.server.tlsOptions).toBe(tlsOptions);
  });

  test("should refuse a slug that names no org", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const result = service.bootLogin("missing");

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: "Organization with slug 'missing' not found" })
    );
  });

  test.each([
    { name: "no config", seed: false },
    { name: "an inactive config", seed: true }
  ])("should refuse an org with $name and never contact the directory", async ({ seed }) => {
    // Setup
    const { service, seedConfig, organizations, ldapClient } = arrange();
    if (seed) await seedConfig({ isActive: false });
    organizations.slugs.set("acme", { id: ORG_ID, name: "Acme", slug: "acme" });

    // Action
    const result = service.bootLogin("acme");

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({
        message: `Failed to find organization LDAP data in organization with ID '${ORG_ID}'`
      })
    );
    expect(ldapClient.pinTarget).not.toHaveBeenCalled();
  });
});

describe("LdapSignInService.findUserGroups", () => {
  test("should search the group base with the default filter filled in for the user", async () => {
    // Setup
    const { service, ldapClient } = arrange();
    const groups = [{ dn: "cn=eng,ou=groups,dc=example,dc=com", cn: "eng" }];
    ldapClient.searchGroups.mockResolvedValue(groups);
    const config = loginConfig();

    // Action
    const found = await service.findUserGroups(config, { uid: "alice", dn: "uid=alice,ou=people,dc=example,dc=com" });

    // Assert
    expect(found).toBe(groups);
    expect(ldapClient.searchGroups).toHaveBeenCalledWith(config, {
      filter:
        "(|(memberUid=alice)(member=uid=alice,ou=people,dc=example,dc=com)(uniqueMember=uid=alice,ou=people,dc=example,dc=com))",
      base: "ou=groups,dc=example,dc=com"
    });
  });

  test("should fill the user into the config's own group filter", async () => {
    // Setup
    const { service, ldapClient } = arrange();
    const config = loginConfig({ groupSearchFilter: "(&(objectClass=group)(member={{.UserDN}})(cn=*{{.Username}}*))" });

    // Action
    await service.findUserGroups(config, { uid: "alice", dn: "uid=alice,dc=x" });

    // Assert
    expect(ldapClient.searchGroups).toHaveBeenCalledWith(config, {
      filter: "(&(objectClass=group)(member=uid=alice,dc=x)(cn=*alice*))",
      base: "ou=groups,dc=example,dc=com"
    });
  });

  test("should refuse a filter that is not valid once the user is filled in, without searching", async () => {
    // Setup
    const { service, ldapClient } = arrange();
    ldapClient.isValidFilter.mockReturnValue(false);

    // Action
    const result = service.findUserGroups(loginConfig(), { uid: "alice)(uid=*", dn: "uid=alice" });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "The group search filter in this organization's LDAP configuration is invalid. Ask an organization admin to fix it under SSO & Provisioning > SSO."
      })
    );
    expect(ldapClient.searchGroups).not.toHaveBeenCalled();
  });
});

describe("LdapSignInService.signIn", () => {
  test("should refuse when the instance disabled LDAP login", async () => {
    // Setup
    const { service, accounts } = arrange({ enabledLoginMethods: [LoginMethod.EMAIL] });

    // Action
    const result = service.signIn(signInInput());

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({ message: "Login with LDAP is disabled by administrator." })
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
    { authEnforced: true, trustLdapEmails: false, mailboxTrust: true, profileSynced: true },
    { authEnforced: false, trustLdapEmails: true, mailboxTrust: true, profileSynced: false },
    { authEnforced: true, trustLdapEmails: true, mailboxTrust: true, profileSynced: true },
    { authEnforced: false, trustLdapEmails: false, mailboxTrust: false, profileSynced: false }
  ])(
    "should trust the mailbox only when the org enforces SSO and owns the domain or the instance trusts LDAP emails (enforced: $authEnforced, instance trusts: $trustLdapEmails)",
    async ({ authEnforced, trustLdapEmails, mailboxTrust, profileSynced }) => {
      // Setup
      const { service, accounts } = arrange({ authEnforced, trustLdapEmails });

      // Action
      await service.signIn(signInInput());

      // Assert
      expect(accounts.resolved[0].mailboxTrust).toBe(mailboxTrust);
      expect(accounts.signedIn[0].markVerified).toBe(mailboxTrust);
      expect(accounts.signedIn[0].profileSync).toEqual(
        profileSynced ? { orgId: ORG_ID, firstName: "Alice", lastName: "Smith" } : undefined
      );
    }
  );

  test("should send a code when only the org trusts its SAML and OIDC identity provider's emails", async () => {
    // Setup
    const { service, accounts } = arrange({ trustSsoEmails: true });

    // Action
    await service.signIn(signInInput());

    // Assert
    expect(accounts.resolved[0].mailboxTrust).toBe(false);
    expect(accounts.signedIn[0].markVerified).toBe(false);
  });

  test("should hand the port the sanitized address and the LDAP alias, then admit the user as invited", async () => {
    // Setup
    const { service, accounts, orgMemberships, usageMetering } = arrange();

    // Action
    await service.signIn(signInInput({ callbackPort: 8080 }));

    // Assert
    expect(accounts.found).toEqual([
      { ref: { aliasType: UserAliasType.LDAP, externalId: "ext-1", orgId: ORG_ID }, email: "alice@example.com" }
    ]);
    expect(accounts.resolved[0]).toMatchObject({
      email: "alice@example.com",
      newAlias: { orgId: ORG_ID, username: "alice@example.com" },
      skipWritesWhenStale: true
    });
    expect(orgMemberships.added).toEqual([
      {
        orgId: ORG_ID,
        users: [{ userId: "user-1", inviteEmail: "alice@example.com" }],
        status: OrgMembershipStatus.Invited,
        refuseInactive: true,
        seatCheckVia: UserAliasType.LDAP
      }
    ]);
    expect(accounts.signedIn[0]).toMatchObject({
      authMethod: AuthMethod.LDAP,
      requireAcceptedAccount: true,
      callbackPort: 8080
    });
    expect(usageMetering.seatSyncs).toEqual([ORG_ID]);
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

  test("should report the new account for the caller's telemetry", async () => {
    // Setup
    const { service, accounts } = arrange();
    accounts.resolution = { isNewUser: true };

    // Action
    const session = await service.signIn(signInInput());

    // Assert
    expect(session.newUser).toEqual({ username: "alice@example.com", email: "alice@example.com" });
  });

  test("should stamp the config's last use after the seats sync", async () => {
    // Setup
    const { service, seedConfig, ldapConfigStore } = arrange();
    const config = await seedConfig();

    // Action
    await service.signIn(signInInput({ ldapConfigId: config.id }));

    // Assert
    expect((await ldapConfigStore.findByOrgId(ORG_ID))?.lastUsed).toBeInstanceOf(Date);
  });

  test("should not stamp another org's config", async () => {
    // Setup
    const { service, ldapConfigStore } = arrange();
    const other = await ldapConfigStore.insert(
      LdapConfig.create({ orgId: "other-org", ...ldapSettings({ encryptedLdapBindDN: Buffer.from("x") }) })
    );

    // Action
    await service.signIn(signInInput({ ldapConfigId: other.id }));

    // Assert
    expect((await ldapConfigStore.findByOrgId("other-org"))?.lastUsed).toBeNull();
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
    const group = (id: string, orgId = ORG_ID) =>
      Group.restore({ id, name: id, slug: id, orgId, createdAt: new Date(0), updatedAt: new Date(0) });
    const orgGroup = (id: string, orgId = ORG_ID) => ({ group: group(id, orgId), role: "member", roleId: null });

    const seedMaps = async (ldapGroupMapStore: InMemoryLdapGroupMapStore, maps: [string, string][]) => {
      for (const [ldapGroupCN, groupId] of maps) {
        // eslint-disable-next-line no-await-in-loop
        await ldapGroupMapStore.insert(LdapGroupMap.create({ ldapConfigId: CONFIG_ID, ldapGroupCN, groupId }));
      }
    };

    test("should join the mapped groups the directory lists and leave the mapped ones it does not, reading from the primary", async () => {
      // Setup
      const { service, accounts, memberships, ldapGroupMapStore, groupManagementService, groupService } = arrange();
      const listByConfigId = vi.spyOn(ldapGroupMapStore, "listByConfigId");
      await seedMaps(ldapGroupMapStore, [
        ["Engineers", "g-eng"],
        ["Ops", "g-ops"],
        ["Sales", "g-sales"]
      ]);
      groupManagementService.listOrgGroups.mockResolvedValue([
        orgGroup("g-eng"),
        orgGroup("g-ops"),
        orgGroup("g-sales")
      ]);
      groupService.findUserGroupsInOrg.mockResolvedValue([group("g-ops"), group("g-sales"), group("g-unmapped")]);
      accounts.resolution = { user: { id: "user-7", username: "alice@example.com" } };

      // Action
      await service.signIn(
        signInInput({
          groups: [
            { dn: "cn=engineers", cn: "engineers" },
            { dn: "cn=sales", cn: "SALES" }
          ]
        })
      );

      // Assert
      expect(listByConfigId).toHaveBeenCalledWith(CONFIG_ID, { readFrom: ReadFrom.Primary });
      expect(groupManagementService.listOrgGroups).toHaveBeenCalledWith(ORG_ID, { readFrom: ReadFrom.Primary });
      expect(groupService.findUserGroupsInOrg).toHaveBeenCalledWith(
        { orgId: ORG_ID, userId: "user-7" },
        { readFrom: ReadFrom.Primary }
      );
      expect(memberships.added).toEqual([
        {
          tx: memberships.transactions[0],
          change: {
            group: { id: "g-eng", orgId: ORG_ID, rootOrgId: ROOT_ORG_ID, slug: "g-eng" },
            userIds: ["user-7"],
            strict: true
          }
        }
      ]);
      expect(memberships.removed).toEqual([
        {
          tx: memberships.transactions[0],
          change: {
            group: { id: "g-ops", orgId: ORG_ID, rootOrgId: ROOT_ORG_ID, slug: "g-ops" },
            userIds: ["user-7"],
            strict: true
          }
        }
      ]);
      expect(memberships.transactions).toHaveLength(1);
    });

    test("should not map a group of another org", async () => {
      // Setup
      const { service, memberships, ldapGroupMapStore, groupManagementService } = arrange();
      await seedMaps(ldapGroupMapStore, [["Engineers", "g-eng"]]);
      groupManagementService.listOrgGroups.mockResolvedValue([orgGroup("g-eng", "elsewhere")]);

      // Action
      await service.signIn(signInInput({ groups: [{ dn: "cn=engineers", cn: "Engineers" }] }));

      // Assert
      expect(memberships.added).toEqual([]);
    });

    test("should remove the user from every mapped group when the directory lists none", async () => {
      // Setup
      const { service, memberships, ldapGroupMapStore, groupManagementService, groupService } = arrange();
      await seedMaps(ldapGroupMapStore, [["Ops", "g-ops"]]);
      groupManagementService.listOrgGroups.mockResolvedValue([orgGroup("g-ops")]);
      groupService.findUserGroupsInOrg.mockResolvedValue([group("g-ops")]);

      // Action
      await service.signIn(signInInput({ groups: [] }));

      // Assert
      expect(memberships.removed.map(({ change }) => change.group.id)).toEqual(["g-ops"]);
    });

    test.each([
      { name: "the directory's groups were not searched", groups: undefined, stale: false },
      { name: "the alias is stale", groups: [{ dn: "cn=engineers", cn: "Engineers" }], stale: true }
    ])("should not sync groups when $name", async ({ groups, stale }) => {
      // Setup
      const { service, accounts, memberships, ldapGroupMapStore, groupManagementService, groupService } = arrange();
      await seedMaps(ldapGroupMapStore, [["Engineers", "g-eng"]]);
      accounts.resolution = { isStale: stale };

      // Action
      await service.signIn(signInInput({ groups }));

      // Assert
      expect(groupManagementService.listOrgGroups).not.toHaveBeenCalled();
      expect(groupService.findUserGroupsInOrg).not.toHaveBeenCalled();
      expect(memberships.added).toEqual([]);
      expect(memberships.removed).toEqual([]);
    });
  });
});
