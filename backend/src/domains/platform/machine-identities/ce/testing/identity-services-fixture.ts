import { createMongoAbility, MongoAbility } from "@casl/ability";
import { vi } from "vitest";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ActorPermission, Permission, TRetainRole } from "@app/domains/platform/access-control/ce/module";
import { FakeMembershipService } from "@app/domains/platform/access-control/ce/testing/fake-membership-service";
import { FakeAlertLifecycleService } from "@app/domains/platform/alerting/ce/testing/fake-alert-lifecycle-service";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import {
  orgAdminPermissions,
  orgMemberPermissions,
  orgNoAccessPermissions
} from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import {
  projectAdminPermissions,
  projectNoAccessPermissions,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";
import { TPrincipal } from "@app/lib/auth/principal";

import { Identity, TIdentityRecord } from "../models/identity";
import { TIdentityListingStore, TProjectMemberPolicy } from "../services/dependencies";
import { IdentityDirectory } from "../services/helpers/identity-directory";
import { IdentityLifecycle } from "../services/helpers/identity-lifecycle";
import { IdentityMembershipListing } from "../services/helpers/identity-membership-listing";
import { IdentityService, TIdentityServiceDeps } from "../services/identities/service";
import { ProjectIdentityService } from "../services/project-identities/service";
import { buildAccessTokenService } from "./build-access-token-service";
import { buildMachineIdentitiesStores } from "./build-machine-identities-stores";

type TRules = MongoAbility["rules"];
type TMembershipListing = IdentityMembershipListing;

export const ORG_ID = "org-1";
export const PROJECT_ID = "project-1";

const rulesOf = (raw: unknown) => createMongoAbility<MongoAbility>(raw as never).rules;

export const ORG_ROLE_RULES: Record<string, TRules> = {
  [OrgMembershipRole.Admin]: rulesOf(orgAdminPermissions),
  [OrgMembershipRole.Member]: rulesOf(orgMemberPermissions),
  [OrgMembershipRole.NoAccess]: rulesOf(orgNoAccessPermissions)
};

export const PROJECT_ROLE_RULES: Record<string, TRules> = {
  [ProjectMembershipRole.Admin]: rulesOf(projectAdminPermissions),
  [ProjectMembershipRole.NoAccess]: rulesOf(projectNoAccessPermissions),
  [ProjectMembershipRole.Member]: []
};

export const MANAGE_ALL: TRules = [{ action: "manage", subject: "all" }];

// What Project Management answers for an admin-or-member product.
export const retainProjectAdmin = (projectId: string): TRetainRole => ({
  role: ProjectMembershipRole.Admin,
  scope: { scope: "project", projectId },
  holders: { usersOnly: false, countsUnexpiredTemporary: true },
  enforced: "when-losing-a-holder",
  refusal: "Privileged Access Manager must keep at least one admin"
});

export const buildActor = ({
  principal = userPrincipal(),
  shouldUseNewPrivilegeSystem = true
}: {
  principal?: TPrincipal;
  shouldUseNewPrivilegeSystem?: boolean;
} = {}): TActorContext =>
  actorContext({
    principal,
    org: actorOrg({ id: ORG_ID, shouldUseNewPrivilegeSystem })
  });

// A slug outside the table resolves as a custom role that grants nothing.
const rolePermissions = (table: Record<string, TRules>, roles: string[]) =>
  roles.map((role) =>
    role in table
      ? { permission: Permission.fromRules({ rules: table[role] as never }) }
      : {
          permission: Permission.fromRules({ rules: [] }),
          role: { id: `role-${role}`, slug: role }
        }
  );

// The two services over in-memory stores and the real Access Control membership service. The actor holds `actorRules`
// in both the org and the project; target roles resolve through the role tables above.
export const buildIdentityServices = ({
  actorRules = MANAGE_ALL,
  adminIdentityIds = [],
  projectType = "secret-manager",
  retainAdmin
}: {
  actorRules?: TRules;
  adminIdentityIds?: string[];
  projectType?: string;
  retainAdmin?: TRetainRole;
} = {}) => {
  const stores = buildMachineIdentitiesStores();
  const membershipService = new FakeMembershipService();
  const alertLifecycleService = new FakeAlertLifecycleService();
  const usageMeteringService = new FakeUsageMeteringService();
  const licenseService = new FakeLicenseService();
  const instanceConfigService = new FakeInstanceConfigService({
    settings: { adminIdentityIds }
  });
  const accessTokenService = buildAccessTokenService(stores);
  const bumpRevocationVersion = vi.spyOn(accessTokenService, "bumpRevocationVersion");
  const organizationsService = new FakeOrganizationsService();
  const lockoutCache = { listLockedAuthMethods: vi.fn().mockResolvedValue([]) };
  const listingStore = {
    findIdentityWithAuthMethods: vi.fn<TIdentityListingStore["findIdentityWithAuthMethods"]>(async (identityId) => {
      const identity = await stores.identityStore.findById(identityId);
      return identity ? { identity: identity.toJSON(), authMethods: [] } : null;
    }),
    findIdentityDetails: vi.fn<TIdentityListingStore["findIdentityDetails"]>(
      async ({ identityId, orgId, projectId }) => {
        const identity = (await stores.identityStore.findById(identityId))?.toJSON();
        if (!identity || identity.orgId !== orgId || identity.projectId !== projectId) return null;
        return { ...identity, authMethods: [] };
      }
    ),
    listIdentities: vi.fn<TIdentityListingStore["listIdentities"]>().mockResolvedValue({ docs: [], count: 0 }),
    listOrgLevelIdentitiesByIds: vi.fn<TIdentityListingStore["listOrgLevelIdentitiesByIds"]>(async (identityIds) =>
      (await stores.identityStore.findByIds(identityIds))
        .map((identity) => identity.toJSON())
        .filter((identity) => identity.projectId === null)
        .map(({ id, name, hasDeleteProtection }) => ({ id, name, hasDeleteProtection }))
    ),
    listIdentityFacts: vi.fn<TIdentityListingStore["listIdentityFacts"]>().mockResolvedValue([]),
    listAuthMethods: vi.fn<TIdentityListingStore["listAuthMethods"]>().mockResolvedValue(new Map())
  } satisfies TIdentityListingStore;
  const membershipListing = {
    listOrgIdentityMemberships: vi.fn<TMembershipListing["listOrgIdentityMemberships"]>().mockResolvedValue([]),
    countOrgIdentityMemberships: vi.fn<TMembershipListing["countOrgIdentityMemberships"]>().mockResolvedValue(0),
    searchOrgIdentityMemberships: vi
      .fn<TMembershipListing["searchOrgIdentityMemberships"]>()
      .mockResolvedValue({ docs: [], totalCount: 0 }),
    searchScopedIdentityMemberships: vi
      .fn<TMembershipListing["searchScopedIdentityMemberships"]>()
      .mockResolvedValue({ docs: [], totalCount: 0 }),
    countScopedIdentityMemberships: vi.fn<TMembershipListing["countScopedIdentityMemberships"]>().mockResolvedValue({}),
    listIdentityProjectMemberships: vi
      .fn<TMembershipListing["listIdentityProjectMemberships"]>()
      .mockResolvedValue({ identityMemberships: [], totalCount: 0 }),
    pageIdentityMemberships: vi
      .fn<TMembershipListing["pageIdentityMemberships"]>()
      .mockResolvedValue({ docs: [], totalCount: 0 }),
    listProjectIdentityMembers: vi.fn<TMembershipListing["listProjectIdentityMembers"]>().mockResolvedValue([]),
    countProjectIdentityMembers: vi.fn<TMembershipListing["countProjectIdentityMembers"]>().mockResolvedValue(0)
  } satisfies TIdentityServiceDeps["membershipListing"];

  const actorPermission = (actor: TActorContext) =>
    ActorPermission.of({
      rules: actorRules as never,
      usesNewPrivilegeSystem: actor.org.shouldUseNewPrivilegeSystem
    });
  const orgPermissionService = {
    getOrgPermission: vi.fn(async ({ actor }: { actor: TActorContext }) => actorPermission(actor)),
    getOrgPermissionByRoles: vi.fn(async ({ roles }: { roles: string[] }) => rolePermissions(ORG_ROLE_RULES, roles))
  };
  const folderGrantPermissions = {
    getProjectPermissionWithFolderGrants: vi.fn(async ({ actor }: { actor: TActorContext }) => actorPermission(actor))
  };
  const projectPermissionService = {
    getProjectPermissionByRoles: vi.fn(async ({ roles }: { roles: string[] }) =>
      rolePermissions(PROJECT_ROLE_RULES, roles)
    )
  };
  const assertAllowsRoleSlugs = vi.fn<TProjectMemberPolicy["assertAllowsRoleSlugs"]>();
  const retainAdminIn = vi.fn<TProjectMemberPolicy["retainAdminIn"]>(() => retainAdmin);
  const projectMemberPolicy: TProjectMemberPolicy = {
    assertAllowsRoleSlugs,
    retainAdminIn
  };
  const projectsService = {
    findProject: vi.fn(async (projectId: string) => ({
      id: projectId,
      orgId: ORG_ID,
      type: projectType
    })),
    listOrgProjects: vi.fn<TProjectsService["listOrgProjects"]>().mockResolvedValue({ projects: [], count: 0 })
  };
  const identityDirectory = new IdentityDirectory({ listingStore, membershipService });

  const lifecycle = new IdentityLifecycle({
    transactionRunner: stores.transactionRunner,
    membershipService,
    accessTokenService,
    alertLifecycleService,
    usageMeteringService,
    instanceConfigService
  });

  const identityService = new IdentityService({
    transactionRunner: stores.transactionRunner,
    identityStore: stores.identityStore,
    listingStore,
    membershipListing,
    identityDirectory,
    lockoutCache,
    lifecycle,
    membershipService,
    orgPermissionService: orgPermissionService as never,
    folderGrantPermissions: folderGrantPermissions as never,
    licenseService,
    usageMeteringService,
    organizationsService,
    projectsService,
    accessTokenService
  });

  const projectIdentityService = new ProjectIdentityService({
    identityStore: stores.identityStore,
    identityDirectory,
    lockoutCache,
    lifecycle,
    membershipService,
    folderGrantPermissions: folderGrantPermissions as never,
    projectPermissionService: projectPermissionService as never,
    projectMemberPolicy,
    projectsService: projectsService as never,
    roleService: membershipService.access.roleService,
    licenseService
  });

  // An identity row with its org membership (and project membership for a project identity).
  const seedIdentity = async ({
    orgId = ORG_ID,
    projectId = null,
    name = "ci-bot",
    hasDeleteProtection = false,
    orgRole = OrgMembershipRole.NoAccess,
    projectRole = ProjectMembershipRole.Admin,
    memberOf = ORG_ID
  }: {
    orgId?: string;
    projectId?: string | null;
    name?: string;
    hasDeleteProtection?: boolean;
    orgRole?: string;
    projectRole?: string;
    memberOf?: string | null;
  } = {}) => {
    const now = new Date();
    // Restored, not created, so a test can seed a name that predates the log-safe rule.
    const record: TIdentityRecord = {
      ...Identity.create({ name: "placeholder", orgId }).toJSON(),
      name,
      projectId,
      hasDeleteProtection,
      createdAt: now,
      updatedAt: now
    };
    const identity = Identity.restore(record);
    await stores.identityStore.insert(identity);
    if (memberOf) {
      await membershipService.access.seed.membership({
        scope: AccessScope.Organization,
        orgId: memberOf,
        actor: { identityId: identity.id },
        roles: [{ role: orgRole }]
      });
    }
    if (projectId) {
      await membershipService.access.seed.membership({
        scope: AccessScope.Project,
        orgId,
        projectId,
        actor: { identityId: identity.id },
        roles: [{ role: projectRole }]
      });
    }
    return identity;
  };

  const revocationsFor = (identityId: string) =>
    [...(stores.revocationStore.snapshot() as Map<string, { identityId: string }>).values()].filter(
      (row) => row.identityId === identityId
    );

  return {
    ...stores,
    identityService,
    projectIdentityService,
    membershipService,
    alertLifecycleService,
    usageMeteringService,
    licenseService,
    organizationsService,
    projectsService,
    listingStore,
    membershipListing,
    accessTokenService,
    bumpRevocationVersion,
    assertAllowsRoleSlugs,
    retainAdminIn,
    seedIdentity,
    revocationsFor
  };
};
