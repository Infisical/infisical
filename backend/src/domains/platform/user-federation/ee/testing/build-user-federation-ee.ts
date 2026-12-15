import { createMongoAbility, MongoAbility } from "@casl/ability";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus, TUsersInsert } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { ActorPermission, Group, TGroupManagementService } from "@app/domains/platform/access-control/ce/module";
import { FakeMembershipService } from "@app/domains/platform/access-control/ce/testing/fake-membership-service";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { orgAdminPermissions } from "@app/domains/platform/organizations/ce/module";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { InMemoryUserStore } from "@app/domains/platform/user-accounts/ce/testing/in-memory-user-store";

import { buildUserFederation } from "../../ce/testing/build-user-federation";
import {
  SsoConfigChange,
  TGithubClient,
  TLdapClient,
  TLdapGroup,
  TLdapServer,
  TOidcClient,
  TSubjectTokenClient,
  TUserFederationEeStores
} from "../services/dependencies";
import { GithubOrgSyncService } from "../services/github-org-sync/service";
import { SsoConfigGuards } from "../services/helpers/sso-config-guards";
import { SsoConfigLifecycle } from "../services/helpers/sso-config-lifecycle";
import { SsoConfigWrites } from "../services/helpers/sso-config-writes";
import { LdapService } from "../services/ldap/service";
import { OidcService } from "../services/oidc/service";
import { SamlService } from "../services/saml/service";
import { ScimService } from "../services/scim/service";
import { SsoMethodService } from "../services/sso-methods/service";
import { InMemoryGithubOrgSyncConfigStore } from "./in-memory-github-org-sync-config-store";
import { InMemoryLdapConfigStore } from "./in-memory-ldap-config-store";
import { InMemoryLdapGroupMapStore } from "./in-memory-ldap-group-map-store";
import { InMemoryOidcConfigStore } from "./in-memory-oidc-config-store";
import { InMemorySamlConfigStore } from "./in-memory-saml-config-store";
import { InMemoryScimDirectoryStore } from "./in-memory-scim-directory-store";
import { InMemoryScimEventStore } from "./in-memory-scim-event-store";
import { InMemoryScimGroupLocks } from "./in-memory-scim-group-locks";
import { InMemoryScimTokenStore } from "./in-memory-scim-token-store";

export const SITE_URL = "https://app.example.com";

export const AUTH_SECRET = "test-auth-secret";

// Refuses the URLs a test lists, as the instance refuses internal addresses, and fails to resolve the hosts it lists.
class FakeUrlPolicy implements Pick<TOidcClient, "assertUrlAllowed"> {
  refused = new Set<string>();

  unresolvable = new Set<string>();

  checked: string[] = [];

  assertUrlAllowed = async (url: string) => {
    this.checked.push(url);
    if (this.refused.has(url)) throw new RuleViolationError({ message: "Local IPs not allowed as URL" });
    const { hostname } = new URL(url);
    if (this.unresolvable.has(hostname)) {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
    }
  };
}

const notFaked = () => {
  throw new Error("Not faked by buildUserFederationEe");
};

// A collaborator, or the part of one, no service under test reaches: a method nobody assigned fails the test.
export const unused = <T>(): T =>
  new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, property) => (property in target || property === "then" ? target[property] : notFaked)
  }) as T;

// The EE services over in-memory stores and the CE services they write the org's sign-in settings through. Every
// org gets SSO settings, a verified email domain and an admin's permissions unless a test changes them.
export const buildUserFederationEe = () => {
  const federation = buildUserFederation();
  const samlConfigStore = new InMemorySamlConfigStore();
  const oidcConfigStore = new InMemoryOidcConfigStore();
  const ldapConfigStore = new InMemoryLdapConfigStore();
  const ldapGroupMapStore = new InMemoryLdapGroupMapStore();
  const scimTokenStore = new InMemoryScimTokenStore();
  const scimEventStore = new InMemoryScimEventStore();
  const githubOrgSyncConfigStore = new InMemoryGithubOrgSyncConfigStore();
  const scimDirectoryStore = new InMemoryScimDirectoryStore();
  const snapshotted = [
    samlConfigStore,
    oidcConfigStore,
    ldapConfigStore,
    ldapGroupMapStore,
    scimTokenStore,
    scimEventStore,
    githubOrgSyncConfigStore,
    scimDirectoryStore,
    federation.orgSsoSettingsStore,
    federation.externalGroupRoleMappingStore
  ];
  const transactionRunner = new InMemoryTransactionRunner<TUserFederationEeStores>(
    {
      snapshot: () => snapshotted.map((store) => store.snapshot()),
      restore: (snapshot) => (snapshot as unknown[]).forEach((state, index) => snapshotted[index].restore(state))
    },
    (locks) => ({
      samlConfigStore,
      oidcConfigStore,
      ldapConfigStore,
      ldapGroupMapStore,
      scimTokenStore,
      scimEventStore,
      githubOrgSyncConfigStore,
      scimGroupLocks: new InMemoryScimGroupLocks(locks),
      scimDirectoryStore: scimDirectoryStore.transactional(),
      externalGroupRoleMappingStore: federation.externalGroupRoleMappingStore,
      locks
    })
  );

  const { orgPermissionService, licenseService } = federation;
  const setAbility = (ability: MongoAbility) => {
    orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({ rules: ability.rules, usesNewPrivilegeSystem: true }) as never;
  };
  setAbility(createMongoAbility<MongoAbility>(orgAdminPermissions));

  const kmsCore = new FakeKmsCore();
  const organizationsService = new FakeOrganizationsService();
  const unverifiedOrgs = new Set<string>();
  const verifiedEmailDomains = { hasVerifiedDomain: async (orgId: string) => !unverifiedOrgs.has(orgId) };
  // Its verify answers isConnected.
  const smtpHealth = new FakeMailer();
  // Set isCloud to run the OIDC config service as on Infisical Cloud.
  const instanceEnv = { isCloud: false };
  const mailer = new FakeMailer();
  const urlPolicy = new FakeUrlPolicy();
  const metrics: { provider: string; action: SsoConfigChange; orgId: string }[] = [];
  const ssoMethodService = new SsoMethodService(samlConfigStore, oidcConfigStore, ldapConfigStore);
  const guards = new SsoConfigGuards(
    organizationsService,
    federation.orgSsoSettingsStore,
    verifiedEmailDomains,
    ssoMethodService
  );
  // What listOrgGroups answers; a test adds a group of another org to stand for one a sub-org links from its root.
  const orgGroups: { id: string; orgId: string; slug: string; name: string }[] = [];
  const restoreGroup = (group: (typeof orgGroups)[number]) =>
    Group.restore({ ...group, createdAt: new Date(0), updatedAt: new Date(0) });
  const groupManagementService = Object.assign(unused<TGroupManagementService>(), {
    listOrgGroups: async () =>
      orgGroups.map((group) => ({ group: restoreGroup(group), role: OrgMembershipRole.Member, roleId: null }))
  });
  const groupService = {
    findGroupsByIds: async ({ ids }: { ids: string[] }) =>
      orgGroups.filter((group) => ids.includes(group.id)).map(restoreGroup)
  };
  // The accounts in User Accounts and their org rows in Access Control that SCIM token expiry notices go to.
  const membershipService = new FakeMembershipService();
  const userStore = new InMemoryUserStore();
  const userService = { listUsersByIds: (userIds: string[]) => userStore.listByIds(userIds) };
  const addOrgAdmin = async (
    orgId: string,
    user: Partial<TUsersInsert> = {},
    // Null leaves the membership's status unset.
    status: OrgMembershipStatus | null = OrgMembershipStatus.Accepted
  ) => {
    const row = userStore.add(user);
    await membershipService.access.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId: row.id },
      status: status ?? undefined,
      roles: [{ role: OrgMembershipRole.Admin }]
    });
    return row;
  };
  // Binds while `connects` is true and finds the groups a test lists, recording each server and search.
  const directory = {
    connects: true,
    connections: [] as TLdapServer[],
    groups: [] as TLdapGroup[],
    searches: [] as { filter: string; base: string }[]
  };
  const ldapClient = Object.assign(directory, {
    assertUrlAllowed: urlPolicy.assertUrlAllowed,
    testConnection: async (server: TLdapServer) => {
      directory.connections.push(server);
      return directory.connects;
    },
    searchGroups: async (_server: TLdapServer, query: { filter: string; base: string }) => {
      directory.searches.push(query);
      return directory.groups;
    }
  } satisfies Pick<TLdapClient, "assertUrlAllowed" | "testConnection" | "searchGroups">);
  // Answers every organization in `readable` for the token it lists (null for no token), recording each check.
  const githubOrgs = {
    readable: new Map<string, string | null>(),
    checks: [] as { accessToken?: string | null; organizationName: string }[]
  };
  const github = Object.assign(githubOrgs, {
    assertOrganizationReadable: async (input: { accessToken?: string | null; organizationName: string }) => {
      githubOrgs.checks.push(input);
      const token = githubOrgs.readable.get(input.organizationName);
      if (token === undefined || (token !== null && token !== input.accessToken)) {
        throw new RuleViolationError({ message: `GitHub organization ${input.organizationName} is not readable` });
      }
    }
  } satisfies Pick<TGithubClient, "assertOrganizationReadable">);
  const recorder = { recordConfigChange: (change: (typeof metrics)[number]) => metrics.push(change) };
  const lifecycle = new SsoConfigLifecycle(
    { samlConfigStore, oidcConfigStore, ldapConfigStore },
    orgPermissionService,
    licenseService,
    guards,
    new SsoConfigWrites(transactionRunner, federation.orgSsoSettingsService),
    recorder
  );
  // Answers every token with `subject`, recording what it was asked to verify; a test sets `refusal` to fail instead.
  const subjectTokens = {
    subject: "subject-id",
    refusal: null as Error | null,
    verified: [] as { issuer: string | null | undefined; subjectToken: string; expectedAudience: string }[]
  };
  const subjectTokenClient: TSubjectTokenClient = {
    verify: async ({ issuerConfig, subjectToken, expectedAudience }) => {
      subjectTokens.verified.push({ issuer: issuerConfig.issuer, subjectToken, expectedAudience });
      if (subjectTokens.refusal) throw subjectTokens.refusal;
      return { subject: subjectTokens.subject, issuer: issuerConfig.issuer ?? "" };
    }
  };

  const encryptFor = async (orgId: string, value: string) => {
    const { encryptor } = await kmsCore.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    return encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
  };

  return {
    ...federation,
    samlConfigStore,
    oidcConfigStore,
    ldapConfigStore,
    ldapGroupMapStore,
    scimTokenStore,
    scimEventStore,
    githubOrgSyncConfigStore,
    scimDirectoryStore,
    transactionRunner,
    kmsCore,
    organizationsService,
    unverifiedOrgs,
    smtpHealth,
    instanceEnv,
    mailer,
    urlPolicy,
    metrics,
    setAbility,
    encryptFor,
    orgGroups,
    addOrgAdmin,
    ldapClient,
    github,
    subjectTokens,
    ssoConfigLifecycle: lifecycle,
    samlService: new SamlService(samlConfigStore, lifecycle, orgPermissionService, kmsCore.kmsDataKeyService, SITE_URL),
    oidcService: new OidcService(
      oidcConfigStore,
      lifecycle,
      orgPermissionService,
      kmsCore.kmsDataKeyService,
      urlPolicy,
      smtpHealth,
      subjectTokenClient,
      instanceEnv
    ),
    ldapService: new LdapService(
      ldapConfigStore,
      ldapGroupMapStore,
      orgPermissionService,
      licenseService,
      kmsCore.kmsDataKeyService,
      groupManagementService,
      guards,
      ldapClient,
      lifecycle,
      groupService
    ),
    scimService: new ScimService(
      scimTokenStore,
      scimEventStore,
      transactionRunner,
      orgPermissionService,
      licenseService,
      mailer,
      { authSecret: AUTH_SECRET, siteUrl: SITE_URL },
      organizationsService,
      membershipService,
      userService
    ),
    // The team sync's collaborators are faked in its own test (team-sync.test.ts); these cover the config CRUD.
    githubOrgSyncService: new GithubOrgSyncService(
      githubOrgSyncConfigStore,
      orgPermissionService,
      licenseService,
      kmsCore.kmsDataKeyService,
      Object.assign(unused<TGithubClient>(), github),
      groupManagementService,
      unused(),
      unused(),
      unused(),
      unused(),
      unused()
    )
  };
};
