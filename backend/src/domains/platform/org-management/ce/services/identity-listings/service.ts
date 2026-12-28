import { ProjectType } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import {
  OrgPermissionAdminConsoleAction,
  OrgPermissionIdentityActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionIdentityActions,
  ProjectPermissionSub,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";
import { OrderByDirection } from "@app/lib/types";

import { TFolderGrantPermissions } from "../dependencies";
import { OrgIdentityListing } from "./listing";
import { filterByIdentityPermission, TProjectReadAccess } from "./search-access";
import {
  OrgIdentityOrderBy,
  OrgIdentitySearchOrderBy,
  SearchIdentitiesScope,
  TIdentityProjectMembership,
  TIdentitySearchFilter,
  TOrgIdentityMembership,
  TPage,
  TScopedIdentityMembership
} from "./types";

export type TIdentityListingServiceDeps = {
  listing: Pick<
    OrgIdentityListing,
    | "listOrgIdentityMemberships"
    | "countOrgIdentityMemberships"
    | "searchOrgIdentityMemberships"
    | "searchScopedIdentityMemberships"
    | "countScopedIdentityMemberships"
    | "listIdentityProjectMemberships"
  >;
  identityService: Pick<TIdentityService, "withLockedAuthMethods">;
  membershipService: Pick<TMembershipService, "findEffectiveOrgMembership" | "pageReachableProjects">;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  folderGrantPermissions: TFolderGrantPermissions;
  projectsService: Pick<TProjectsService, "listOrgProjects">;
};

// The org's identity listings behind /api/v1/identities, /api/v2/identities/search and the v2 org identity
// memberships route: they authorize, then read through OrgIdentityListing.
export type TIdentityListingService = Pick<
  IdentityListingService,
  | "getOrgIdentityMembership"
  | "listOrgIdentityMemberships"
  | "searchOrgIdentityMemberships"
  | "listIdentityProjectMemberships"
  | "searchIdentities"
  | "countIdentities"
>;

export class IdentityListingService {
  constructor(private readonly deps: TIdentityListingServiceDeps) {}

  async getOrgIdentityMembership({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<
    TOrgIdentityMembership & {
      identity: { activeLockoutAuthMethods: string[] };
    }
  > {
    const [doc] = await this.deps.listing.listOrgIdentityMemberships({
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

    const [withLockouts] = await this.deps.identityService.withLockedAuthMethods([doc]);
    return withLockouts;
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

    const identityMemberships = await this.deps.listing.listOrgIdentityMemberships({
      orgId,
      limit,
      offset,
      orderBy,
      orderDirection,
      search
    });
    const totalCount = await this.deps.listing.countOrgIdentityMemberships({ orgId, search });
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

    const { docs, totalCount } = await this.deps.listing.searchOrgIdentityMemberships({
      orgId: actor.org.id,
      limit,
      offset,
      orderBy,
      orderDirection,
      searchFilter
    });
    return { identityMemberships: await this.deps.identityService.withLockedAuthMethods(docs), totalCount };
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
    const membership = await this.deps.membershipService.findEffectiveOrgMembership({
      actor: Actor.identity(identityId),
      orgId: actor.org.id
    });
    if (!membership)
      throw new EntityNotFoundError({
        message: `Failed to find identity with id ${identityId}`
      });
    const permission = await this.deps.orgPermissionService.getOrgPermission({ actor, orgId: actor.org.id });
    permission.assert({ action: OrgPermissionIdentityActions.Read, subject: OrgPermissionSubjects.Identity });

    return this.deps.listing.listIdentityProjectMemberships({
      identityId,
      orgId: actor.org.id,
      ...filter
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

    const { docs, totalCount } = await this.deps.listing.searchScopedIdentityMemberships({
      orgId: actor.org.id,
      scope: Array.from(access.scope),
      accessibleProjectIds: access.accessibleProjectIds,
      searchFilter,
      visible: (rows) => filterByIdentityPermission(rows, access),
      limit,
      offset,
      orderBy,
      orderDirection
    });
    return { identityMemberships: await this.deps.identityService.withLockedAuthMethods(docs), totalCount };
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

    const found = await this.deps.listing.countScopedIdentityMemberships({
      orgId: actor.org.id,
      scope: Array.from(access.scope),
      accessibleProjectIds: access.accessibleProjectIds,
      searchFilter,
      visible: (rows) => filterByIdentityPermission(rows, access)
    });
    if (requestedOrg && found.organization !== undefined) counts.organization = found.organization;
    if (requestedProject && found.project !== undefined) counts.project = found.project;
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
}
