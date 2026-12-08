import { AccessScope, IdentityAuthMethod, MembershipsSchema } from "@app/db/schemas";
import {
  TIdentityMembershipDetail,
  TIdentityMembershipRoleKey,
  TIdentityMembershipRow,
  TIdentityMembershipRowsQuery,
  TMembershipService
} from "@app/domains/platform/access-control/ce/module";
import {
  TIdentityListingFact,
  TIdentityMembershipView,
  TIdentityService
} from "@app/domains/platform/machine-identities/ce/module";
import { TProjectsService } from "@app/domains/platform/projects/ce/module";
import { logger } from "@app/lib/logger";
import { compileMembershipSearch, pageOf, passingRoles, sortByKey } from "@app/lib/search-resource/membership-search";
import { SearchResourceOperators } from "@app/lib/search-resource/search";
import { OrderByDirection } from "@app/lib/types";

// A project's identity membership as the deprecated project identity routes return it.
export type TProjectIdentityMember = {
  id: string;
  identityId: string;
  createdAt: Date;
  updatedAt: Date;
  lastLoginAuthMethod: string | null;
  lastLoginTime: Date | null;
  identity: { id: string; name: string; orgId: string; projectId: string | null; authMethods: IdentityAuthMethod[] };
  project: { id: string; name: string };
  roles: {
    id: string;
    role: string;
    customRoleId: string | null;
    customRoleName: string | null;
    customRoleSlug: string | null;
    isTemporary: boolean;
    temporaryMode: string | null;
    temporaryRange: string | null;
    temporaryAccessStartTime: Date | null;
    temporaryAccessEndTime: Date | null;
  }[];
};

export type TProjectIdentityMemberFilter = {
  orgId: string;
  projectId: string;
  identityId?: string;
  search?: string;
  orderBy?: "name";
  orderDirection?: OrderByDirection;
};

type TPage = { limit?: number; offset?: number };

type TCandidate = {
  id: string;
  membership: TIdentityMembershipRow;
  identity: TIdentityListingFact;
  roles: TIdentityMembershipRoleKey[];
};

// The listings load the whole project and page in memory; identities are billed per seat, so most orgs hold far fewer.
const LARGE_SCOPE_ROWS = 20_000;

export type TProjectIdentityListingDeps = {
  identityService: Pick<TIdentityService, "listIdentityFacts" | "listIdentityAuthMethods">;
  membershipService: Pick<
    TMembershipService,
    "listIdentityMembershipRows" | "listIdentityMembershipDetails" | "countIdentityMemberships"
  >;
  projectsService: Pick<TProjectsService, "findIncludingDeleted">;
};

// A project's paged identity memberships. Access Control lists the project's identity memberships, Machine Identities
// adds the identities' names, and the filter, sort, count and page run here; only the page is then loaded in full. No
// table is joined across domains.
export class ProjectIdentityListing {
  constructor(private readonly deps: TProjectIdentityListingDeps) {}

  // By name, then membership id. Project-owned identities included.
  async pageMemberships({
    orgId,
    projectId,
    limit,
    offset,
    name,
    roles
  }: TPage & { orgId: string; projectId: string; name?: string; roles?: string[] }): Promise<{
    docs: TIdentityMembershipView[];
    totalCount: number;
  }> {
    const search = compileMembershipSearch(
      {
        name: name ? { [SearchResourceOperators.$contains]: name } : undefined,
        role: roles?.length ? { [SearchResourceOperators.$in]: roles } : undefined
      },
      ["customRoleSlug", "role"]
    );
    const candidates = await this.load({
      orgId,
      projectId,
      withRoles: search.referencesRole,
      roleFilter:
        search.requiredRole === undefined
          ? undefined
          : { condition: search.requiredRole, columns: ["customRoleSlug", "role"] }
    });
    const matches = candidates.flatMap((candidate) => {
      const passing = passingRoles(search, candidate.identity.name, candidate.roles);
      return passing ? [{ ...candidate, roles: passing }] : [];
    });
    const page = pageOf(
      sortByKey(matches, ({ identity }) => identity.name.toLowerCase()),
      { limit, offset }
    );

    const [details, authMethods] = await Promise.all([this.details(page), this.authMethods(page)]);
    const docs = page.flatMap(({ membership, identity }): TIdentityMembershipView[] => {
      const detail = details.get(membership.id);
      if (!detail) return [];
      return [
        {
          ...MembershipsSchema.parse(detail),
          identityId: identity.id,
          identity: {
            name: identity.name,
            id: identity.id,
            hasDeleteProtection: identity.hasDeleteProtection,
            orgId: identity.orgId,
            projectId: identity.projectId,
            authMethods: authMethods.get(identity.id) ?? []
          },
          roles: detail.roles.map((role) => ({
            id: role.id,
            role: role.role,
            customRoleSlug: role.customRoleSlug,
            customRoleName: role.customRoleName,
            isTemporary: role.isTemporary,
            temporaryMode: role.temporaryMode,
            temporaryRange: role.temporaryRange,
            temporaryAccessStartTime: role.temporaryAccessStartTime,
            temporaryAccessEndTime: role.temporaryAccessEndTime,
            createdAt: role.createdAt,
            updatedAt: role.updatedAt
          }))
        }
      ];
    });
    return { docs, totalCount: matches.length };
  }

  // Without limit, every identity membership of the project. A membership without a role takes its place in the page
  // but is not returned, as the count includes it.
  async listMembers({
    orgId,
    projectId,
    identityId,
    search,
    orderDirection = OrderByDirection.ASC,
    limit,
    offset
  }: TPage & TProjectIdentityMemberFilter): Promise<TProjectIdentityMember[]> {
    const candidates = await this.load(
      { orgId, projectId, identityId, withRoles: false, includeRoleless: true },
      { nameContains: search }
    );
    const page = pageOf(
      sortByKey(candidates, ({ identity }) => identity.name, orderDirection),
      { limit, offset }
    );
    if (!page.length) return [];

    const [details, authMethods, project] = await Promise.all([
      this.details(page),
      this.authMethods(page),
      this.deps.projectsService.findIncludingDeleted(projectId)
    ]);
    if (!project) return [];
    return page.flatMap(({ membership, identity }): TProjectIdentityMember[] => {
      const detail = details.get(membership.id);
      if (!detail?.roles.length) return [];
      return [
        {
          id: detail.id,
          identityId: identity.id,
          createdAt: detail.createdAt,
          updatedAt: detail.updatedAt,
          identity: {
            id: identity.id,
            name: identity.name,
            projectId: identity.projectId,
            orgId: identity.orgId,
            authMethods: authMethods.get(identity.id) ?? []
          },
          lastLoginAuthMethod: detail.lastLoginAuthMethod ?? null,
          lastLoginTime: detail.lastLoginTime ?? null,
          project: { id: projectId, name: project.name },
          roles: detail.roles
            .map((role) => ({
              id: role.id,
              role: role.role,
              customRoleId: role.customRoleId,
              customRoleName: role.customRoleName,
              customRoleSlug: role.customRoleSlug,
              isTemporary: role.isTemporary,
              temporaryMode: role.temporaryMode,
              temporaryRange: role.temporaryRange,
              temporaryAccessStartTime: role.temporaryAccessStartTime,
              temporaryAccessEndTime: role.temporaryAccessEndTime
            }))
            .sort((a, b) =>
              (a.customRoleName || a.role).toLowerCase().localeCompare((b.customRoleName || b.role).toLowerCase())
            )
        }
      ];
    });
  }

  // Memberships without a role included.
  async countMembers({
    orgId,
    projectId,
    search
  }: {
    orgId: string;
    projectId: string;
    search?: string;
  }): Promise<number> {
    if (!search) {
      return this.deps.membershipService.countIdentityMemberships({ scope: AccessScope.Project, orgId, projectId });
    }
    const candidates = await this.load(
      { orgId, projectId, withRoles: false, includeRoleless: true },
      { nameContains: search }
    );
    return candidates.length;
  }

  private async load(
    {
      projectId,
      ...query
    }: Omit<TIdentityMembershipRowsQuery, "includeOrgScope" | "projectIds"> & { projectId: string },
    { nameContains }: { nameContains?: string } = {}
  ): Promise<TCandidate[]> {
    const rows = await this.deps.membershipService.listIdentityMembershipRows({
      ...query,
      includeOrgScope: false,
      projectIds: [projectId]
    });
    if (rows.length > LARGE_SCOPE_ROWS) {
      logger.warn(
        { orgId: query.orgId, projectId, rowCount: rows.length },
        "Project identity listing loaded more identity memberships into memory than it is sized for"
      );
    }
    if (!rows.length) return [];
    const identities = await this.deps.identityService.listIdentityFacts({
      identityIds: [...new Set(rows.map((row) => row.identityId))]
    });
    const identityById = new Map(identities.map((identity) => [identity.id, identity]));
    const needle = nameContains?.toLowerCase();
    return rows.flatMap((membership) => {
      const identity = identityById.get(membership.identityId);
      if (!identity || (needle && !identity.name.toLowerCase().includes(needle))) return [];
      return [{ id: membership.id, membership, identity, roles: membership.roles }];
    });
  }

  private async details(candidates: TCandidate[]): Promise<Map<string, TIdentityMembershipDetail>> {
    if (!candidates.length) return new Map();
    const details = await this.deps.membershipService.listIdentityMembershipDetails(
      candidates.map(({ membership }) => membership.id)
    );
    return new Map(details.map((detail) => [detail.id, detail]));
  }

  private async authMethods(candidates: TCandidate[]): Promise<Map<string, IdentityAuthMethod[]>> {
    return this.deps.identityService.listIdentityAuthMethods([
      ...new Set(candidates.map(({ identity }) => identity.id))
    ]);
  }
}
