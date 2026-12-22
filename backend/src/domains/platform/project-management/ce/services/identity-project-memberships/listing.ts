import { IdentityAuthMethod, MembershipsSchema } from "@app/db/schemas";
import { TIdentityMembershipDetail, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  TIdentityListingFact,
  TIdentityMembershipView,
  TIdentityService
} from "@app/domains/platform/machine-identities/ce/module";
import { TProjectsService } from "@app/domains/platform/projects/ce/module";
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
  membership: TIdentityMembershipDetail;
  identity: TIdentityListingFact;
};

export type TProjectIdentityListingDeps = {
  identityService: Pick<TIdentityService, "listIdentityFacts" | "listIdentityAuthMethods">;
  membershipService: Pick<TMembershipService, "listScopeIdentityMemberships">;
  projectsService: Pick<TProjectsService, "findIncludingDeleted">;
};

// A project's paged identity memberships. Access Control lists the project's identity memberships with their roles,
// Machine Identities adds the identities' names, and the filter, sort, count and page run here; the page then gets its
// auth methods. No table is joined across domains.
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
    const candidates = await this.load({ orgId, projectId });
    const matches = candidates.filter(
      (candidate) => passingRoles(search, candidate.identity.name, candidate.membership.roles) !== null
    );
    const page = pageOf(
      sortByKey(matches, ({ identity }) => identity.name.toLowerCase()),
      { limit, offset }
    );

    const authMethods = await this.authMethods(page);
    const docs = page.map(({ membership: detail, identity }): TIdentityMembershipView => ({
      ...MembershipsSchema.parse(detail),
      identityId: identity.id,
      identity: {
        name: identity.name,
        id: identity.id,
        hasDeleteProtection: identity.hasDeleteProtection,
        isDisabled: identity.isDisabled,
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
    }));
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
      { orgId, projectId, identityId },
      { nameContains: search, includeRoleless: true }
    );
    const page = pageOf(
      sortByKey(candidates, ({ identity }) => identity.name, orderDirection),
      { limit, offset }
    );
    if (!page.length) return [];

    const [authMethods, project] = await Promise.all([
      this.authMethods(page),
      this.deps.projectsService.findIncludingDeleted(projectId)
    ]);
    if (!project) return [];
    return page.flatMap(({ membership: detail, identity }): TProjectIdentityMember[] => {
      if (!detail.roles.length) return [];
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
    const candidates = await this.load({ orgId, projectId }, { nameContains: search, includeRoleless: true });
    return candidates.length;
  }

  // Memberships without a role are left out unless includeRoleless is set.
  private async load(
    { orgId, projectId, identityId }: { orgId: string; projectId: string; identityId?: string },
    { nameContains, includeRoleless = false }: { nameContains?: string; includeRoleless?: boolean } = {}
  ): Promise<TCandidate[]> {
    const memberships = await this.deps.membershipService.listScopeIdentityMemberships({
      orgId,
      includeOrgScope: false,
      projectIds: [projectId],
      identityId
    });
    if (!memberships.length) return [];
    const identities = await this.deps.identityService.listIdentityFacts([
      ...new Set(memberships.map((membership) => membership.actorIdentityId as string))
    ]);
    const identityById = new Map(identities.map((identity) => [identity.id, identity]));
    const needle = nameContains?.toLowerCase();
    return memberships.flatMap((membership) => {
      const identity = identityById.get(membership.actorIdentityId as string);
      if (!identity || (!includeRoleless && !membership.roles.length)) return [];
      if (needle && !identity.name.toLowerCase().includes(needle)) return [];
      return [{ id: membership.id, membership, identity }];
    });
  }

  private async authMethods(candidates: TCandidate[]): Promise<Map<string, IdentityAuthMethod[]>> {
    return this.deps.identityService.listIdentityAuthMethods([
      ...new Set(candidates.map(({ identity }) => identity.id))
    ]);
  }
}
