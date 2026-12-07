import { AccessScope, IdentityAuthMethod, OrgMembershipRole, ProjectType, ProjectVersion } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  Meter,
  PlanFeature,
  PlanLimit,
  SeatUsage,
  TLicenseService,
  TUsageMeteringService
} from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionAdminConsoleAction,
  OrgPermissionIdentityActions,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionIdentityActions,
  ProjectPermissionSub,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";
import { SearchResourceOperators } from "@app/lib/search-resource/search";
import { OrderByDirection } from "@app/lib/types";

import { Identity, TIdentityRecord } from "../../models/identity";
import { TokenAuth } from "../../models/token-auth";
import {
  OrgIdentityOrderBy,
  OrgIdentitySearchOrderBy,
  SearchIdentitiesScope,
  TAccessTokenService,
  TAvailableIdentity,
  TFolderGrantPermissions,
  TIdentityDetails,
  TIdentityListingStore,
  TIdentityMembershipDetails,
  TIdentityMembershipScope,
  TIdentityMembershipView,
  TIdentityMetadataInput,
  TIdentityNameSearch,
  TIdentityProjectMembership,
  TIdentityRootOrg,
  TIdentitySearchFilter,
  TIdentityService,
  TIdentityStore,
  TIdentityTransaction,
  TIdentityWithMetadata,
  TLockoutCache,
  TMachineIdentitiesStores,
  TOrgIdentityMembership,
  TPage,
  TProjectIdentityMember,
  TProjectIdentityMemberFilter,
  TScopedIdentityMembership,
  TWithLockedAuthMethods
} from "../dependencies";
import { IdentityDirectory } from "../helpers/identity-directory";
import { IdentityLifecycle } from "../helpers/identity-lifecycle";
import {
  assertIdentitySeatAvailable,
  CUSTOM_ROLE_NEEDS_RBAC,
  IDENTITY_LIMIT_REACHED,
  V2_DELETE_PROTECTED
} from "../helpers/identity-plan-rules";
import { filterByIdentityPermission, TProjectReadAccess } from "./identity-search-access";

export type TIdentityServiceDeps = {
  transactionRunner: TTransactionRunner<TMachineIdentitiesStores>;
  identityStore: Pick<TIdentityStore, "findById" | "findByIds" | "searchByName">;
  listingStore: TIdentityListingStore;
  identityDirectory: Pick<IdentityDirectory, "findIdentityDetails" | "listIdentities" | "findIdentityMembership">;
  lockoutCache: Pick<TLockoutCache, "listLockedAuthMethods">;
  lifecycle: IdentityLifecycle;
  membershipService: Pick<
    TMembershipService,
    | "findEffectiveOrgMembership"
    | "getMemberById"
    | "getMember"
    | "listOrgMembershipsReaching"
    | "pageReachableProjects"
    | "listIdentitiesWithActiveOrgAccess"
    | "listDirectIdentityIds"
    | "countIdentitiesInProjects"
  >;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission" | "getOrgPermissionByRoles">;
  folderGrantPermissions: Pick<TFolderGrantPermissions, "getProjectPermissionWithFolderGrants">;
  licenseService: Pick<TLicenseService, "getPlan" | "getSeatCountScope" | "getSeatUsage">;
  usageMeteringService: Pick<TUsageMeteringService, "syncSeats" | "emit">;
  organizationsService: Pick<TOrganizationsService, "within" | "findRootOrganization">;
  projectsService: Pick<TProjectsService, "listOrgProjects">;
  accessTokenService: Pick<TAccessTokenService, "within">;
};

export class IdentityService implements TIdentityService {
  constructor(private readonly deps: TIdentityServiceDeps) {}

  async findById(identityId: string, options?: TReadOptions): Promise<Identity | null> {
    return this.deps.identityStore.findById(identityId, options);
  }

  async findByIds(identityIds: string[], options?: TReadOptions): Promise<Identity[]> {
    return this.deps.identityStore.findByIds(identityIds, options);
  }

  // The instance admin's search over every org's identities.
  async searchByName(input: TIdentityNameSearch): Promise<{ identities: Identity[]; total: number }> {
    return this.deps.identityStore.searchByName(input);
  }

  // Identities in the org's live V3 Secrets Management projects through an active membership, directly or through a
  // group.
  async countSecretManagerProjectIdentities(orgId: string): Promise<number> {
    const { projects } = await this.deps.projectsService.listOrgProjects(orgId, {});
    const projectIds = projects
      .filter((project) => project.type === ProjectType.SecretManager && project.version === ProjectVersion.V3)
      .map((project) => project.id);
    return this.deps.membershipService.countIdentitiesInProjects(projectIds);
  }

  // Joins the caller's transaction. Only the identity row: the caller writes its memberships.
  within(tx: TTransaction): TIdentityTransaction {
    const runner = this.deps.transactionRunner.within(tx);
    return {
      findById: async (identityId) => runner.run(async ({ stores }) => stores.identityStore.findById(identityId)),
      createIdentity: async (input) =>
        runner.run(async ({ stores }) => {
          const identity = Identity.create(input);
          await stores.identityStore.insert(identity);
          return identity;
        }),
      attachTokenAuth: async ({ identity, policy, tokenName, orgId, rootOrgId, parentOrgId }) =>
        runner.run(async ({ stores }) => {
          await stores.tokenAuthStore.insert(TokenAuth.create({ identityId: identity.id, policy }));
          return this.deps.accessTokenService.within(tx).issuePersisted({
            identityId: identity.id,
            identityName: identity.name,
            authMethod: IdentityAuthMethod.TOKEN_AUTH,
            orgId,
            rootOrgId,
            parentOrgId,
            subOrganizationId: orgId,
            policy,
            name: tokenName
          });
        })
    };
  }

  async createOrgIdentityMembership({
    actor,
    orgId,
    name,
    role,
    hasDeleteProtection,
    metadata
  }: {
    actor: TActorContext;
    orgId: string;
    name: string;
    role: string;
    hasDeleteProtection: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityDetails> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor,
      orgId
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Create,
      subject: OrgPermissionSubjects.Identity
    });

    const [rolePermission] = await this.deps.orgPermissionService.getOrgPermissionByRoles({
      orgId,
      roles: [role]
    });
    const customRole = rolePermission?.role;
    // Before the transaction: a plan cache miss calls the License Server.
    const plan = await this.deps.licenseService.getPlan(orgId);
    if (customRole && !plan.has(PlanFeature.Rbac)) throw new RuleViolationError({ message: CUSTOM_ROLE_NEEDS_RBAC });
    if (role !== OrgMembershipRole.NoAccess) {
      permission.assertBounds({
        actions: OrgPermissionIdentityActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Identity,
        targets: [{ permission: rolePermission.permission }],
        message: "Failed to create identity"
      });
    }

    const identity = Identity.create({ name, orgId, hasDeleteProtection });
    const seatCountScope = this.deps.licenseService.getSeatCountScope(orgId);
    const written = await this.deps.lifecycle.create({
      identity,
      orgRoles: {
        roles: [{ role, isTemporary: false }],
        customRoleIds: customRole ? new Map([[role, customRole.id]]) : new Map()
      },
      metadata,
      // Counted under the seat lock in the create's transaction, so concurrent creates can't pass the limit together.
      beforeCreate: async (tx) => {
        if (!plan.isLimited(PlanLimit.Identities)) return;
        const counts = await this.deps.organizationsService.within(tx).lockAndCountBillableOrgActors(seatCountScope);
        if (!counts)
          throw new EntityNotFoundError({
            message: `Organization with ID '${orgId}' not found`
          });
        if (plan.exceeds(PlanLimit.Identities, SeatUsage.fromBillableActors(counts).identitiesUsed)) {
          throw new RuleViolationError({ message: IDENTITY_LIMIT_REACHED });
        }
      }
    });
    await this.deps.usageMeteringService.syncSeats(orgId);
    this.deps.usageMeteringService.emit(orgId, Meter.Identities);
    return { ...identity.toJSON(), authMethods: [], metadata: written };
  }

  async updateOrgIdentityMembership({
    actor,
    identityId,
    name,
    role,
    hasDeleteProtection,
    metadata
  }: {
    actor: TActorContext;
    identityId: string;
    name?: string;
    role?: string;
    hasDeleteProtection?: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityWithMetadata> {
    const { membership, permission } = await this.requireOrgMembership(
      actor,
      identityId,
      OrgPermissionIdentityActions.Edit
    );

    let customRoleId: string | undefined;
    if (role) {
      const [rolePermission] = await this.deps.orgPermissionService.getOrgPermissionByRoles({
        orgId: actor.org.id,
        roles: [role]
      });
      if (rolePermission?.role) {
        const plan = await this.deps.licenseService.getPlan(actor.org.id);
        if (!plan.has(PlanFeature.Rbac)) throw new RuleViolationError({ message: CUSTOM_ROLE_NEEDS_RBAC });
      }
      const current = await this.deps.membershipService.getMemberById(membership.id);
      const held = await this.deps.orgPermissionService.getOrgPermissionByRoles({
        orgId: actor.org.id,
        roles: current ? current.boundedRoleSlugs() : [],
        ignoreUnresolvedRoles: true
      });
      permission.assertOutranks({
        actions: OrgPermissionIdentityActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Identity,
        held,
        message: "Failed to change the roles of a more privileged identity"
      });
      permission.assertBounds({
        actions: OrgPermissionIdentityActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Identity,
        targets: [{ permission: rolePermission?.permission }],
        message: "Failed to update identity"
      });
      customRoleId = rolePermission?.role?.id;
    }

    await this.deps.lifecycle.assertMayModify(actor, identityId);
    const identity = await this.requireIdentity(identityId);
    identity.assertNotProjectManaged();
    if (name) identity.assertCanBeRenamedTo(name);

    // A parent org's identity is renamed and protected only from its own org; here it only gets a role. The truthiness
    // check is the v1 API's: `hasDeleteProtection: false` alone changes nothing.
    const owned = identity.isOwnedBy(actor.org.id);
    const changed = owned && Boolean(name || hasDeleteProtection);
    if (changed) identity.applyEdits({ name, hasDeleteProtection });

    const saved = await this.deps.lifecycle.update({
      identity,
      changed,
      metadata: owned ? metadata : undefined,
      alsoWrite: role
        ? async (memberships) => {
            await memberships.changeMembership({
              membershipId: membership.id,
              roles: {
                roles: [{ role, isTemporary: false }],
                customRoleIds: customRoleId ? new Map([[role, customRoleId]]) : new Map()
              }
            });
          }
        : undefined
    });
    return {
      ...saved.identity.toJSON(),
      metadata: saved.metadata,
      orgId: actor.org.id
    };
  }

  async deleteOwnedOrgIdentity({
    actor,
    identityId
  }: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TIdentityRecord> {
    const current = await this.deps.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: actor.org.id },
      Actor.identity(identityId)
    );
    if (!current)
      throw new EntityNotFoundError({
        message: `Failed to find identity with id ${identityId}`
      });

    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor,
      orgId: actor.org.id
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Delete,
      subject: OrgPermissionSubjects.Identity
    });
    const held = await this.deps.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: current.boundedRoleSlugs(),
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: OrgPermissionIdentityActions.Delete,
      subject: OrgPermissionSubjects.Identity,
      held,
      message: "Failed to remove a more privileged identity from the organization"
    });
    await this.deps.lifecycle.assertMayModify(actor, identityId);

    const identity = await this.requireIdentity(identityId);
    identity.assertNotProjectManaged();
    if (!identity.isOwnedBy(actor.org.id)) {
      throw new RuleViolationError({
        message: "Identity is not owned by this organization"
      });
    }
    identity.assertDeletable();
    await this.deps.lifecycle.delete({ identity, meterOrgId: actor.org.id });
    return { ...identity.toJSON(), orgId: actor.org.id };
  }

  async getOrgIdentityMembership({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<
    TOrgIdentityMembership & {
      identity: { activeLockoutAuthMethods: string[] };
    }
  > {
    const [doc] = await this.deps.listingStore.listOrgIdentityMemberships({
      orgId: actor.org.id,
      identityId
    });
    if (!doc)
      throw new EntityNotFoundError({
        message: `Failed to find identity with id ${identityId}`
      });

    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor,
      orgId: doc.orgId
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Read,
      subject: OrgPermissionSubjects.Identity
    });

    const activeLockoutAuthMethods = await this.deps.lockoutCache.listLockedAuthMethods(identityId);
    return { ...doc, identity: { ...doc.identity, activeLockoutAuthMethods } };
  }

  async listOrgIdentityMemberships({
    actor,
    orgId,
    limit,
    offset,
    orderBy,
    orderDirection,
    search
  }: TPage & {
    actor: TActorContext;
    orgId: string;
    orderBy?: OrgIdentityOrderBy;
    orderDirection?: OrderByDirection;
    search?: string;
  }): Promise<{
    identityMemberships: TOrgIdentityMembership[];
    totalCount: number;
  }> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor,
      orgId
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Read,
      subject: OrgPermissionSubjects.Identity
    });

    const identityMemberships = await this.deps.listingStore.listOrgIdentityMemberships({
      orgId,
      limit,
      offset,
      orderBy,
      orderDirection,
      search
    });
    const totalCount = await this.deps.listingStore.countOrgIdentityMemberships({ orgId, search });
    return { identityMemberships, totalCount };
  }

  async searchOrgIdentityMemberships({
    actor,
    limit,
    offset,
    orderBy,
    orderDirection,
    searchFilter = {}
  }: TPage & {
    actor: TActorContext;
    orderBy?: OrgIdentityOrderBy;
    orderDirection?: OrderByDirection;
    searchFilter?: TIdentitySearchFilter;
  }): Promise<{
    identityMemberships: (TOrgIdentityMembership & {
      identity: { activeLockoutAuthMethods: string[] };
    })[];
    totalCount: number;
  }> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor,
      orgId: actor.org.id
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Read,
      subject: OrgPermissionSubjects.Identity
    });

    const { docs, totalCount } = await this.deps.listingStore.searchOrgIdentityMemberships({
      orgId: actor.org.id,
      limit,
      offset,
      orderBy,
      orderDirection,
      searchFilter
    });
    return { identityMemberships: await this.withLockedAuthMethods(docs), totalCount };
  }

  async listIdentityProjectMemberships({
    actor,
    identityId,
    ...filter
  }: TPage & {
    actor: TActorContext;
    identityId: string;
    search?: string;
    orderDirection?: OrderByDirection;
    excludeProjectType?: ProjectType;
  }): Promise<{
    identityMemberships: TIdentityProjectMembership[];
    totalCount: number;
  }> {
    await this.requireOrgMembership(actor, identityId, OrgPermissionIdentityActions.Read);

    return this.deps.listingStore.listIdentityProjectMemberships({
      identityId,
      orgId: actor.org.id,
      ...filter
    });
  }

  // The root org where the identity has an org membership of its own that holds a role.
  async getIdentityRootOrg(identityId: string): Promise<TIdentityRootOrg | undefined> {
    const memberships = (
      await this.deps.membershipService.listOrgMembershipsReaching(Actor.identity(identityId))
    ).filter((membership) => !membership.viaGroupId && membership.roles.length > 0);
    const orgs = await Promise.all(
      memberships.map(async (membership) => {
        const org = await this.deps.organizationsService.findRootOrganization(membership.orgId);
        return org && { id: org.id, name: org.name, slug: org.slug, role: membership.roles[0] };
      })
    );
    return orgs.find((org) => org !== null);
  }

  async createOrgIdentity({
    actor,
    name,
    hasDeleteProtection,
    metadata
  }: {
    actor: TActorContext;
    name: string;
    hasDeleteProtection: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityDetails> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Create,
      subject: OrgPermissionSubjects.Identity
    });

    const orgId = actor.org.id;
    await assertIdentitySeatAvailable(this.deps.licenseService, orgId);

    const identity = Identity.create({ name, orgId, hasDeleteProtection });
    const written = await this.deps.lifecycle.create({
      identity,
      orgRoles: IdentityLifecycle.noAccessOrgRole(),
      metadata
    });
    await this.deps.lifecycle.afterCreate({ orgId, inProject: false });
    return { ...identity.toJSON(), authMethods: [], metadata: written };
  }

  async updateOrgIdentity({
    actor,
    identityId,
    name,
    hasDeleteProtection,
    metadata
  }: {
    actor: TActorContext;
    identityId: string;
    name?: string;
    hasDeleteProtection?: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityWithMetadata> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Edit,
      subject: OrgPermissionSubjects.Identity
    });

    const identity = await this.requireOrgOwnedIdentity(actor, identityId);
    const saved = await this.deps.lifecycle.edit({ actor, identity, name, hasDeleteProtection, metadata });
    return { ...saved.identity.toJSON(), metadata: saved.metadata };
  }

  async deleteOrgIdentity({
    actor,
    identityId
  }: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TIdentityRecord> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Delete,
      subject: OrgPermissionSubjects.Identity
    });
    const current = await this.deps.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: actor.org.id },
      Actor.identity(identityId)
    );
    const held = await this.deps.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: current ? current.boundedRoleSlugs() : [],
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: OrgPermissionIdentityActions.Delete,
      subject: OrgPermissionSubjects.Identity,
      held,
      message: "Failed to remove a more privileged identity from the organization"
    });

    const identity = await this.requireOrgOwnedIdentity(actor, identityId);
    await this.deps.lifecycle.assertMayModify(actor, identityId);
    identity.assertDeletable(V2_DELETE_PROTECTED);
    await this.deps.lifecycle.delete({ identity, meterOrgId: actor.org.id });
    return identity.toJSON();
  }

  async getOrgIdentity({
    actor,
    identityId
  }: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TIdentityDetails & { activeLockoutAuthMethods: string[] }> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Read,
      subject: OrgPermissionSubjects.Identity
    });

    const identity = await this.deps.identityDirectory.findIdentityDetails({
      identityId,
      orgId: actor.org.id,
      projectId: null
    });
    if (!identity)
      throw new EntityNotFoundError({
        message: `Identity with id ${identityId} not found`
      });
    const activeLockoutAuthMethods = await this.deps.lockoutCache.listLockedAuthMethods(identity.id);
    return { ...identity, activeLockoutAuthMethods };
  }

  async listOrgIdentities({
    actor,
    limit,
    offset,
    search
  }: TPage & { actor: TActorContext; search?: string }): Promise<{
    docs: TIdentityWithMetadata[];
    count: number;
  }> {
    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor
    });
    permission.assert({
      action: OrgPermissionIdentityActions.Read,
      subject: OrgPermissionSubjects.Identity
    });
    return this.deps.identityDirectory.listIdentities({
      orgId: actor.org.id,
      projectId: null,
      search,
      offset,
      limit
    });
  }

  async searchIdentities({
    actor,
    scope,
    limit,
    offset,
    orderBy,
    orderDirection,
    searchFilter = {}
  }: TPage & {
    actor: TActorContext;
    scope: SearchIdentitiesScope[];
    orderBy?: OrgIdentitySearchOrderBy;
    orderDirection?: OrderByDirection;
    searchFilter?: TIdentitySearchFilter;
  }): Promise<{
    identityMemberships: (TScopedIdentityMembership & {
      identity: { activeLockoutAuthMethods: string[] };
    })[];
    totalCount: number;
  }> {
    const access = await this.resolveSearchAccess(actor, scope);
    if (!access.scope.size) return { identityMemberships: [], totalCount: 0 };

    const search = {
      orgId: actor.org.id,
      scope: Array.from(access.scope),
      accessibleProjectIds: access.accessibleProjectIds,
      searchFilter
    };
    if (access.conditionalProjectIds.size === 0) {
      const { docs, totalCount } = await this.deps.listingStore.searchScopedIdentityMemberships({
        ...search,
        limit,
        offset,
        orderBy,
        orderDirection
      });
      return { identityMemberships: await this.withLockedAuthMethods(docs), totalCount };
    }

    // A conditional Read rule hides some rows SQL can't tell apart, so page in memory after the per-row check.
    const { docs } = await this.deps.listingStore.searchScopedIdentityMemberships({
      ...search,
      orderBy,
      orderDirection
    });
    const visible = filterByIdentityPermission(docs, access);
    const pageOffset = offset ?? 0;
    const pageLimit = limit ?? visible.length;
    return {
      identityMemberships: await this.withLockedAuthMethods(visible.slice(pageOffset, pageOffset + pageLimit)),
      totalCount: visible.length
    };
  }

  async countIdentities({
    actor,
    scope,
    searchFilter = {}
  }: {
    actor: TActorContext;
    scope: SearchIdentitiesScope[];
    searchFilter?: TIdentitySearchFilter;
  }): Promise<{ organization?: number; project?: number }> {
    const requestedOrg = scope.includes(SearchIdentitiesScope.OrganizationScope);
    const requestedProject = scope.includes(SearchIdentitiesScope.ProjectScope);
    const access = await this.resolveSearchAccess(actor, scope);

    const counts: { organization?: number; project?: number } = {};
    if (requestedOrg) counts.organization = 0;
    if (requestedProject) counts.project = 0;
    if (!access.scope.size) return counts;

    if (access.conditionalProjectIds.size === 0) {
      const found = await this.deps.listingStore.countScopedIdentityMemberships({
        orgId: actor.org.id,
        scope: Array.from(access.scope),
        accessibleProjectIds: access.accessibleProjectIds,
        searchFilter
      });
      if (requestedOrg && found.organization !== undefined) counts.organization = found.organization;
      if (requestedProject && found.project !== undefined) counts.project = found.project;
      return counts;
    }

    // Org rows take no per-identity conditions, so SQL still counts them; project rows are listed and checked.
    if (requestedOrg && access.scope.has(SearchIdentitiesScope.OrganizationScope)) {
      const found = await this.deps.listingStore.countScopedIdentityMemberships({
        orgId: actor.org.id,
        scope: [SearchIdentitiesScope.OrganizationScope],
        accessibleProjectIds: [],
        searchFilter
      });
      counts.organization = found.organization ?? 0;
    }
    if (requestedProject && access.scope.has(SearchIdentitiesScope.ProjectScope)) {
      const refs = await this.deps.listingStore.listScopedIdentityRefs({
        orgId: actor.org.id,
        scope: [SearchIdentitiesScope.ProjectScope],
        accessibleProjectIds: access.accessibleProjectIds,
        searchFilter
      });
      counts.project = filterByIdentityPermission(refs, access).length;
    }
    return counts;
  }

  // Which scopes and projects the search may read. An org admin who can reach every project reads them all without a
  // per-project check; anyone else gets the projects they are in whose permission allows reading identities.
  private async resolveSearchAccess(
    actor: TActorContext,
    requested: SearchIdentitiesScope[]
  ): Promise<
    {
      scope: Set<SearchIdentitiesScope>;
      accessibleProjectIds: string[];
    } & TProjectReadAccess
  > {
    const scope = new Set(requested);
    const orgPermission = await this.deps.orgPermissionService.getOrgPermission({ actor });
    const canReadOrgIdentities = orgPermission.can({
      action: OrgPermissionIdentityActions.Read,
      subject: OrgPermissionSubjects.Identity
    });
    if (!canReadOrgIdentities) scope.delete(SearchIdentitiesScope.OrganizationScope);

    const accessibleProjectIds: string[] = [];
    const projectPermissions: TProjectReadAccess["projectPermissions"] = new Map();
    const conditionalProjectIds = new Set<string>();
    if (scope.has(SearchIdentitiesScope.ProjectScope)) {
      const canAccessAllProjects = orgPermission.can({
        action: OrgPermissionAdminConsoleAction.AccessAllProjects,
        subject: OrgPermissionSubjects.AdminConsole
      });
      // Org identity:read gates it too, so access-all-projects alone can't enumerate project identities.
      if (canAccessAllProjects && canReadOrgIdentities) {
        const { projects } = await this.deps.projectsService.listOrgProjects(actor.org.id, {});
        accessibleProjectIds.push(...projects.map((project) => project.id));
      } else {
        const { projectIds: candidates } = await this.deps.membershipService.pageReachableProjects({
          actor: Actor.fromPrincipal(actor.principal),
          orgIds: [actor.org.id]
        });
        const checks = await Promise.all(
          candidates.map(async (projectId) => {
            try {
              const permission = await this.deps.folderGrantPermissions.getProjectPermissionWithFolderGrants({
                actor,
                projectId
              });
              // A conditional rule passes this broad check too; the per-row check honors its identityId condition.
              return permission.can({
                action: ProjectPermissionIdentityActions.Read,
                subject: ProjectPermissionSub.Identity
              })
                ? { projectId, permission: permission.toAbility() }
                : null;
            } catch {
              return null;
            }
          })
        );
        checks.forEach((entry) => {
          if (!entry) return;
          accessibleProjectIds.push(entry.projectId);
          projectPermissions.set(entry.projectId, entry.permission);
          const rules = entry.permission.rulesFor(ProjectPermissionIdentityActions.Read, ProjectPermissionSub.Identity);
          if (rules.some((rule) => rule.conditions)) conditionalProjectIds.add(entry.projectId);
        });
      }
      if (accessibleProjectIds.length === 0) scope.delete(SearchIdentitiesScope.ProjectScope);
    }
    return {
      scope,
      accessibleProjectIds,
      projectPermissions,
      conditionalProjectIds
    };
  }

  async withLockedAuthMethods<T extends { identity: { id: string } }>(rows: T[]): Promise<TWithLockedAuthMethods<T>[]> {
    return Promise.all(
      rows.map(async (row) => ({
        ...row,
        identity: {
          ...row.identity,
          activeLockoutAuthMethods: await this.deps.lockoutCache.listLockedAuthMethods(row.identity.id)
        }
      }))
    );
  }

  // The identity's membership in the actor's org, after the actor's org permission allows action on identities.
  private async requireOrgMembership(actor: TActorContext, identityId: string, action: OrgPermissionIdentityActions) {
    const membership = await this.deps.membershipService.findEffectiveOrgMembership({
      actor: Actor.identity(identityId),
      orgId: actor.org.id
    });
    if (!membership)
      throw new EntityNotFoundError({
        message: `Failed to find identity with id ${identityId}`
      });

    const permission = await this.deps.orgPermissionService.getOrgPermission({
      actor,
      orgId: actor.org.id
    });
    permission.assert({ action, subject: OrgPermissionSubjects.Identity });
    return { membership, permission };
  }

  private async requireIdentity(identityId: string): Promise<Identity> {
    const identity = await this.deps.identityStore.findById(identityId);
    if (!identity)
      throw new EntityNotFoundError({
        message: `Failed to find identity with id ${identityId}`
      });
    return identity;
  }

  // The v2 org routes reach only identities the actor's org owns, never a project's.
  private async requireOrgOwnedIdentity(actor: TActorContext, identityId: string): Promise<Identity> {
    const identity = await this.deps.identityStore.findById(identityId);
    if (!identity || !identity.isOwnedBy(actor.org.id) || identity.isProjectManaged()) {
      throw new EntityNotFoundError({
        message: `Identity with id ${identityId} not found`
      });
    }
    return identity;
  }

  async findIdentityMembership(input: {
    scope: TIdentityMembershipScope;
    identityId: string;
  }): Promise<TIdentityMembershipDetails | null> {
    return this.deps.identityDirectory.findIdentityMembership(input);
  }

  async pageIdentityMemberships({
    scope,
    limit,
    offset,
    name,
    roles
  }: TPage & { scope: TIdentityMembershipScope; name?: string; roles?: string[] }): Promise<{
    docs: TIdentityMembershipView[];
    totalCount: number;
  }> {
    return this.deps.listingStore.pageIdentityMemberships({
      scope,
      limit,
      offset,
      searchFilter: {
        name: name ? { [SearchResourceOperators.$contains]: name } : undefined,
        role: roles?.length ? { [SearchResourceOperators.$in]: roles } : undefined
      }
    });
  }

  // Org scope: the root org's identities not yet in the sub-org. Project scope: identities with active access to the
  // project's org (their own active row, or none and an active group) not yet in the project. Project-owned identities
  // are never offered.
  async listAvailableIdentities({
    scope,
    rootOrgId
  }: {
    scope: TIdentityMembershipScope;
    rootOrgId: string;
  }): Promise<TAvailableIdentity[]> {
    const [candidates, alreadyIn] = await Promise.all([
      scope.scope === AccessScope.Project
        ? this.deps.membershipService.listIdentitiesWithActiveOrgAccess(scope.orgId)
        : this.deps.membershipService.listDirectIdentityIds({ scope: AccessScope.Organization, orgId: rootOrgId }),
      this.deps.membershipService.listDirectIdentityIds(scope)
    ]);
    return this.deps.listingStore.listOrgLevelIdentitiesByIds([...candidates].filter((id) => !alreadyIn.has(id)));
  }

  async listProjectIdentityMembers(input: TPage & TProjectIdentityMemberFilter): Promise<TProjectIdentityMember[]> {
    return this.deps.listingStore.listProjectIdentityMembers(input);
  }

  async countProjectIdentityMembers(input: { projectId: string; search?: string }): Promise<number> {
    return this.deps.listingStore.countProjectIdentityMembers(input);
  }
}
