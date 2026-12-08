import { AccessScope, IdentityAuthMethod, MembershipsSchema } from "@app/db/schemas";
import {
  TIdentityMembershipDetail,
  TIdentityMembershipRoleKey,
  TIdentityMembershipRow,
  TIdentityMembershipRowsQuery,
  TIdentityRoleFilterColumn,
  TMembershipService
} from "@app/domains/platform/access-control/ce/module";
import { TProjectsService } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";
import { OrderByDirection } from "@app/lib/types";

import {
  OrgIdentityOrderBy,
  OrgIdentitySearchOrderBy,
  SearchIdentitiesScope,
  TIdentityListingFact,
  TIdentityListingStore,
  TIdentityMembershipScope,
  TIdentityMembershipView,
  TIdentityMetadata,
  TIdentityProjectMembership,
  TIdentitySearchFilter,
  TOrgIdentityMembership,
  TPage,
  TProjectIdentityMember,
  TProjectIdentityMemberFilter,
  TScopedIdentityMembership,
  TScopedIdentityRef,
  TScopedIdentitySearch
} from "../dependencies";
import {
  compileIdentitySearch,
  pageOf,
  passingRoles,
  roleSortKey,
  sortByKey,
  TIdentitySearch
} from "./identity-listing-rows";

// The listings load the whole scope and page in memory; identities are billed per seat, so most orgs hold far fewer.
const LARGE_SCOPE_ROWS = 20_000;

const SCOPED_SEARCH_ROLE_COLUMNS: TIdentityRoleFilterColumn[] = ["customRoleName", "customRoleSlug", "role"];
const SLUG_ROLE_COLUMNS: TIdentityRoleFilterColumn[] = ["customRoleSlug", "role"];

type TCandidate = {
  id: string;
  membership: TIdentityMembershipRow;
  identity: TIdentityListingFact;
  // Only the role rows the search passed, and empty when the read didn't load them.
  roles: TIdentityMembershipRoleKey[];
};

type TScopedCandidate = TScopedIdentityRef & { candidate: TCandidate };

// Narrows the matches before they are counted and paged, such as by a per-row permission check.
export type TVisibleScopedRows = <T extends TScopedIdentityRef>(rows: T[]) => T[];

type TOwnerLogin = { lastLoginTime: Date; lastLoginAuthMethod: string | null };

const toSearchScope = (scope: AccessScope.Organization | AccessScope.Project): SearchIdentitiesScope =>
  scope === AccessScope.Organization ? SearchIdentitiesScope.OrganizationScope : SearchIdentitiesScope.ProjectScope;

const roleView = (role: TIdentityMembershipDetail["roles"][number]) => ({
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
});

const ownerLoginKey = (identityId: string, orgId: string) => `${identityId}:${orgId}`;

const rowsQuery = (
  base: Pick<TIdentityMembershipRowsQuery, "orgId" | "includeOrgScope" | "projectIds">,
  search: TIdentitySearch,
  sortsByRole: boolean,
  roleColumns: TIdentityRoleFilterColumn[]
): TIdentityMembershipRowsQuery => ({
  ...base,
  withRoles: sortsByRole || search.referencesRole,
  roleFilter: search.requiredRole === undefined ? undefined : { condition: search.requiredRole, columns: roleColumns }
});

const matching = (candidates: TCandidate[], search: TIdentitySearch): TCandidate[] =>
  candidates.flatMap((candidate) => {
    const roles = passingRoles(search, candidate.identity.name, candidate.roles);
    return roles ? [{ ...candidate, roles }] : [];
  });

export type TIdentityMembershipListingDeps = {
  listingStore: Pick<TIdentityListingStore, "listIdentityFacts" | "listAuthMethods">;
  membershipService: Pick<
    TMembershipService,
    | "listIdentityMembershipRows"
    | "listIdentityMembershipDetails"
    | "listIdentityOrgLogins"
    | "countIdentityMemberships"
    | "listAttributes"
  >;
  projectsService: Pick<TProjectsService, "listProjectsByIds" | "findIncludingDeleted">;
};

// The paged identity listings. Access Control lists the scope's identity memberships, this domain adds the
// identities' names, and the filter, sort, count and page run here; only the page is then loaded in full. No table is
// joined across domains.
export class IdentityMembershipListing {
  constructor(private readonly deps: TIdentityMembershipListingDeps) {}

  // The v1 org listing. Project-owned identities are left out.
  async listOrgIdentityMemberships({
    orgId,
    identityId,
    limit,
    offset,
    orderDirection = OrderByDirection.ASC,
    search
  }: TPage & {
    orgId: string;
    identityId?: string;
    orderBy?: OrgIdentityOrderBy;
    orderDirection?: OrderByDirection;
    search?: string;
  }): Promise<TOrgIdentityMembership[]> {
    const candidates = await this.load(
      { orgId, includeOrgScope: true, identityId, withRoles: false },
      { nameContains: search }
    );
    const orgOwned = candidates.filter(({ identity }) => identity.projectId === null);
    // Role sorts by name too: no column orders roles here.
    const sorted = sortByKey(orgOwned, ({ identity }) => identity.name, orderDirection);
    return this.toOrgMemberships(pageOf(sorted, { limit, offset }), { withTlsCert: true });
  }

  // Counts project-owned identities and memberships without a role too, unlike the listing; the v1 total always has.
  async countOrgIdentityMemberships({ orgId, search }: { orgId: string; search?: string }): Promise<number> {
    if (!search)
      return this.deps.membershipService.countIdentityMemberships({ scope: AccessScope.Organization, orgId });
    const candidates = await this.load(
      { orgId, includeOrgScope: true, withRoles: false, includeRoleless: true },
      { nameContains: search }
    );
    return candidates.length;
  }

  // The v1 search. Role filters match a role's slug or built-in name.
  async searchOrgIdentityMemberships({
    orgId,
    limit,
    offset,
    orderBy = OrgIdentityOrderBy.Name,
    orderDirection = OrderByDirection.ASC,
    searchFilter
  }: TPage & {
    orgId: string;
    orderBy?: OrgIdentityOrderBy;
    orderDirection?: OrderByDirection;
    searchFilter?: TIdentitySearchFilter;
  }): Promise<{ docs: TOrgIdentityMembership[]; totalCount: number }> {
    const search = compileIdentitySearch(searchFilter, SLUG_ROLE_COLUMNS);
    const byRole = orderBy === OrgIdentityOrderBy.Role;
    const candidates = await this.load(rowsQuery({ orgId, includeOrgScope: true }, search, byRole, SLUG_ROLE_COLUMNS));
    const matches = matching(
      candidates.filter(({ identity }) => identity.projectId === null),
      search
    );
    const sorted = sortByKey(
      matches,
      byRole ? ({ roles }) => roleSortKey(roles) : ({ identity }) => identity.name,
      orderDirection
    );
    return {
      docs: await this.toOrgMemberships(pageOf(sorted, { limit, offset }), { withTlsCert: false }),
      totalCount: matches.length
    };
  }

  // The v2 search over the org's rows and the accessible projects' rows; see TScopedIdentitySearch.
  async searchScopedIdentityMemberships({
    limit,
    offset,
    orderBy = OrgIdentitySearchOrderBy.Name,
    orderDirection = OrderByDirection.ASC,
    visible,
    ...search
  }: TPage &
    TScopedIdentitySearch & {
      orderBy?: OrgIdentitySearchOrderBy;
      orderDirection?: OrderByDirection;
      visible?: TVisibleScopedRows;
    }): Promise<{ docs: TScopedIdentityMembership[]; totalCount: number }> {
    const matches = await this.scopedMatches(search, orderBy === OrgIdentitySearchOrderBy.Role, visible);

    let ownerLogins: Map<string, TOwnerLogin> | undefined;
    let keyOf: (row: TScopedCandidate) => string | number | null;
    if (orderBy === OrgIdentitySearchOrderBy.Role) {
      keyOf = ({ candidate }) => roleSortKey(candidate.roles);
    } else if (orderBy === OrgIdentitySearchOrderBy.LastLogin) {
      const logins = await this.ownerLogins(
        search.orgId,
        matches.map(({ candidate }) => candidate)
      );
      ownerLogins = logins;
      keyOf = ({ candidate }) =>
        (
          candidate.membership.lastLoginTime ??
          logins.get(ownerLoginKey(candidate.identity.id, candidate.identity.orgId))?.lastLoginTime
        )?.getTime() ?? null;
    } else {
      keyOf = ({ candidate }) => candidate.identity.name.toLowerCase();
    }
    const page = pageOf(sortByKey(matches, keyOf, orderDirection), { limit, offset }).map(({ candidate }) => candidate);

    const projectIds = [
      ...new Set(page.flatMap(({ membership }) => (membership.projectId ? [membership.projectId] : [])))
    ];
    const [details, authMethods, projects, logins] = await Promise.all([
      this.details(page),
      this.authMethods(page),
      projectIds.length
        ? this.deps.projectsService.listProjectsByIds({ projectIds, orgIds: [search.orgId] })
        : Promise.resolve([]),
      ownerLogins ?? this.ownerLogins(search.orgId, page)
    ]);
    const projectById = new Map(projects.map((project) => [project.id, project]));
    const docs = page.flatMap(({ membership, identity }): TScopedIdentityMembership[] => {
      const detail = details.get(membership.id);
      if (!detail) return [];
      const owner = logins.get(ownerLoginKey(identity.id, identity.orgId));
      const project = membership.projectId ? projectById.get(membership.projectId) : undefined;
      return [
        {
          id: detail.id,
          identityId: identity.id,
          scope: toSearchScope(membership.scope),
          orgId: detail.scopeOrgId,
          projectId: detail.scopeProjectId ?? null,
          createdAt: detail.createdAt,
          updatedAt: detail.updatedAt,
          lastLoginTime: detail.lastLoginTime ?? owner?.lastLoginTime ?? null,
          lastLoginAuthMethod: detail.lastLoginAuthMethod ?? owner?.lastLoginAuthMethod ?? null,
          project: project ? { id: project.id, name: project.name, slug: project.slug, type: project.type } : null,
          identity: {
            id: identity.id,
            name: identity.name,
            hasDeleteProtection: identity.hasDeleteProtection,
            orgId: identity.orgId,
            authMethods: authMethods.get(identity.id) ?? []
          },
          roles: detail.roles.map((role) => ({ ...roleView(role), customRoleDescription: role.customRoleDescription }))
        }
      ];
    });
    return { docs, totalCount: matches.length };
  }

  async countScopedIdentityMemberships({
    visible,
    ...search
  }: TScopedIdentitySearch & { visible?: TVisibleScopedRows }): Promise<{ organization?: number; project?: number }> {
    const includeOrg = search.scope.includes(SearchIdentitiesScope.OrganizationScope);
    const includeProject = search.scope.includes(SearchIdentitiesScope.ProjectScope);
    const matches = await this.scopedMatches(search, false, visible);
    const countOf = (scope: SearchIdentitiesScope) => matches.filter((match) => match.scope === scope).length;
    return {
      organization: includeOrg ? countOf(SearchIdentitiesScope.OrganizationScope) : undefined,
      project: includeProject ? countOf(SearchIdentitiesScope.ProjectScope) : undefined
    };
  }

  // The identity's project memberships in the org's live projects, by project name.
  async listIdentityProjectMemberships({
    identityId,
    orgId,
    limit,
    offset,
    search,
    orderDirection = OrderByDirection.ASC,
    excludeProjectType
  }: TPage & {
    identityId: string;
    orgId: string;
    search?: string;
    orderDirection?: OrderByDirection;
    excludeProjectType?: string;
  }): Promise<{ identityMemberships: TIdentityProjectMembership[]; totalCount: number }> {
    const candidates = await this.load({
      orgId,
      includeOrgScope: false,
      projectIds: "all",
      identityId,
      withRoles: false
    });
    const projectIds = [...new Set(candidates.map(({ membership }) => membership.projectId as string))];
    const projects = projectIds.length
      ? await this.deps.projectsService.listProjectsByIds({ projectIds, orgIds: [orgId] })
      : [];
    const needle = search?.toLowerCase();
    const projectById = new Map(
      projects
        .filter(
          (project) =>
            (!needle || project.name.toLowerCase().includes(needle)) &&
            (!excludeProjectType || project.type !== excludeProjectType)
        )
        .map((project) => [project.id, project])
    );
    const matches = candidates.flatMap((candidate) => {
      const project = projectById.get(candidate.membership.projectId as string);
      return project ? [{ id: candidate.id, candidate, project }] : [];
    });
    const page = pageOf(
      sortByKey(matches, ({ project }) => project.name.toLowerCase(), orderDirection),
      { limit, offset }
    );

    const [details, authMethods] = await Promise.all([
      this.details(page.map(({ candidate }) => candidate)),
      this.authMethods(page.map(({ candidate }) => candidate))
    ]);
    const identityMemberships = page.flatMap(
      ({ candidate: { identity }, project, id }): TIdentityProjectMembership[] => {
        const detail = details.get(id);
        if (!detail?.roles.length) return [];
        return [
          {
            id,
            identityId,
            createdAt: detail.createdAt,
            updatedAt: detail.updatedAt,
            identity: {
              id: identityId,
              name: identity.name,
              hasDeleteProtection: identity.hasDeleteProtection,
              authMethods: authMethods.get(identityId) ?? []
            },
            project: { id: project.id, name: project.name, type: project.type },
            roles: detail.roles.map(roleView)
          }
        ];
      }
    );
    return { identityMemberships, totalCount: matches.length };
  }

  // Org Management's and Project Management's membership listings, by name. Project-owned identities included, as
  // their org rows have always been listed here.
  async pageIdentityMemberships({
    scope,
    limit,
    offset,
    searchFilter
  }: TPage & { scope: TIdentityMembershipScope; searchFilter?: TIdentitySearchFilter }): Promise<{
    docs: TIdentityMembershipView[];
    totalCount: number;
  }> {
    const search = compileIdentitySearch({ name: searchFilter?.name, role: searchFilter?.role }, SLUG_ROLE_COLUMNS);
    const base =
      scope.scope === AccessScope.Organization
        ? { orgId: scope.orgId, includeOrgScope: true }
        : { orgId: scope.orgId, includeOrgScope: false, projectIds: [scope.projectId] };
    const candidates = await this.load(rowsQuery(base, search, false, SLUG_ROLE_COLUMNS));
    const matches = matching(candidates, search);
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
  async listProjectIdentityMembers({
    orgId,
    projectId,
    identityId,
    search,
    orderDirection = OrderByDirection.ASC,
    limit,
    offset
  }: TPage & TProjectIdentityMemberFilter): Promise<TProjectIdentityMember[]> {
    const candidates = await this.load(
      { orgId, includeOrgScope: false, projectIds: [projectId], identityId, withRoles: false, includeRoleless: true },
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
            .map(roleView)
            .sort((a, b) =>
              (a.customRoleName || a.role).toLowerCase().localeCompare((b.customRoleName || b.role).toLowerCase())
            )
        }
      ];
    });
  }

  // Memberships without a role included.
  async countProjectIdentityMembers({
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
      { orgId, includeOrgScope: false, projectIds: [projectId], withRoles: false, includeRoleless: true },
      { nameContains: search }
    );
    return candidates.length;
  }

  // An org-wide read loads the org's own identities alongside Access Control's rows, as it needs nearly all of them,
  // then only those another org owns (a root org's identities in a sub-org) by id.
  private async load(
    query: TIdentityMembershipRowsQuery,
    { nameContains }: { nameContains?: string } = {}
  ): Promise<TCandidate[]> {
    const [rows, ownIdentities] = await Promise.all([
      this.deps.membershipService.listIdentityMembershipRows(query),
      query.includeOrgScope ? this.deps.listingStore.listIdentityFacts({ orgId: query.orgId }) : Promise.resolve([])
    ]);
    if (rows.length > LARGE_SCOPE_ROWS) {
      logger.warn(
        { orgId: query.orgId, rowCount: rows.length },
        "Identity listing loaded more identity memberships into memory than it is sized for"
      );
    }
    if (!rows.length) return [];
    const identityById = new Map(ownIdentities.map((identity) => [identity.id, identity]));
    const missing = [...new Set(rows.map((row) => row.identityId))].filter((id) => !identityById.has(id));
    (await this.deps.listingStore.listIdentityFacts({ identityIds: missing })).forEach((identity) =>
      identityById.set(identity.id, identity)
    );
    const needle = nameContains?.toLowerCase();
    return rows.flatMap((membership) => {
      const identity = identityById.get(membership.identityId);
      if (!identity || (needle && !identity.name.toLowerCase().includes(needle))) return [];
      return [{ id: membership.id, membership, identity, roles: membership.roles }];
    });
  }

  // Org rows of identities no project owns, and project rows of project-owned identities.
  private async scopedMatches(
    { orgId, scope, accessibleProjectIds, searchFilter }: TScopedIdentitySearch,
    sortsByRole: boolean,
    visible?: TVisibleScopedRows
  ): Promise<TScopedCandidate[]> {
    const includeOrgScope = scope.includes(SearchIdentitiesScope.OrganizationScope);
    const includeProject = scope.includes(SearchIdentitiesScope.ProjectScope);
    if (!includeOrgScope && !includeProject) return [];

    const search = compileIdentitySearch(searchFilter, SCOPED_SEARCH_ROLE_COLUMNS);
    const candidates = await this.load(
      rowsQuery(
        { orgId, includeOrgScope, projectIds: includeProject ? accessibleProjectIds : [] },
        search,
        sortsByRole,
        SCOPED_SEARCH_ROLE_COLUMNS
      )
    );
    const inScope = candidates.filter(({ membership, identity }) =>
      membership.scope === AccessScope.Organization ? identity.projectId === null : identity.projectId !== null
    );
    const matches = matching(inScope, search).map((candidate) => ({
      id: candidate.id,
      identityId: candidate.identity.id,
      scope: toSearchScope(candidate.membership.scope),
      projectId: candidate.membership.projectId,
      candidate
    }));
    return visible ? visible(matches) : matches;
  }

  // A login stamps only the identity's org row in the org that owns it, so a row without one shows that row's. An org
  // row in the owning org is that row, so it has nothing to look up.
  private async ownerLogins(orgId: string, candidates: TCandidate[]): Promise<Map<string, TOwnerLogin>> {
    const missing = candidates.filter(
      ({ membership, identity }) =>
        (membership.lastLoginTime === null || membership.lastLoginAuthMethod === null) &&
        !(membership.scope === AccessScope.Organization && identity.orgId === orgId)
    );
    if (!missing.length) return new Map();
    const logins = await this.deps.membershipService.listIdentityOrgLogins({
      orgIds: [...new Set(missing.map(({ identity }) => identity.orgId))],
      identityIds: [...new Set(missing.map(({ identity }) => identity.id))]
    });
    return new Map(
      logins.map((login) => [
        ownerLoginKey(login.identityId, login.orgId),
        { lastLoginTime: login.lastLoginTime, lastLoginAuthMethod: login.lastLoginAuthMethod }
      ])
    );
  }

  private async details(candidates: TCandidate[]): Promise<Map<string, TIdentityMembershipDetail>> {
    if (!candidates.length) return new Map();
    const details = await this.deps.membershipService.listIdentityMembershipDetails(
      candidates.map(({ membership }) => membership.id)
    );
    return new Map(details.map((detail) => [detail.id, detail]));
  }

  private async authMethods(candidates: TCandidate[]): Promise<Map<string, IdentityAuthMethod[]>> {
    return this.deps.listingStore.listAuthMethods([...new Set(candidates.map(({ identity }) => identity.id))]);
  }

  private async metadata(candidates: TCandidate[]): Promise<Map<string, TIdentityMetadata[]>> {
    if (!candidates.length) return new Map();
    const attributes = await this.deps.membershipService.listAttributes({
      actorType: ActorType.IDENTITY,
      actorIds: [...new Set(candidates.map(({ identity }) => identity.id))]
    });
    const byIdentity = new Map<string, TIdentityMetadata[]>();
    attributes.forEach(({ actorId, id, key, value }) => {
      const metadata = byIdentity.get(actorId);
      if (metadata) metadata.push({ id, key, value });
      else byIdentity.set(actorId, [{ id, key, value }]);
    });
    return byIdentity;
  }

  // The v1 shape: one role, the first one assigned. The v1 search never listed TLS Cert Auth, so it still doesn't.
  private async toOrgMemberships(
    page: TCandidate[],
    { withTlsCert }: { withTlsCert: boolean }
  ): Promise<TOrgIdentityMembership[]> {
    const [details, authMethods, metadata] = await Promise.all([
      this.details(page),
      this.authMethods(page),
      this.metadata(page)
    ]);
    return page.flatMap(({ membership, identity }): TOrgIdentityMembership[] => {
      const detail = details.get(membership.id);
      const [role] = detail?.roles ?? [];
      if (!detail || !role) return [];
      const methods = authMethods.get(identity.id) ?? [];
      return [
        {
          id: detail.id,
          identityId: identity.id,
          orgId: detail.scopeOrgId,
          role: role.role,
          roleId: role.customRoleId,
          createdAt: detail.createdAt,
          updatedAt: detail.updatedAt,
          lastLoginAuthMethod: detail.lastLoginAuthMethod ?? null,
          lastLoginTime: detail.lastLoginTime ?? null,
          customRole: role.customRoleId
            ? {
                id: role.customRoleId,
                name: role.customRoleName as string,
                slug: role.customRoleSlug as string,
                permissions: role.customRolePermissions,
                description: role.customRoleDescription
              }
            : undefined,
          identity: {
            id: identity.id,
            name: identity.name,
            hasDeleteProtection: identity.hasDeleteProtection,
            orgId: identity.orgId,
            authMethods: withTlsCert ? methods : methods.filter((method) => method !== IdentityAuthMethod.TLS_CERT_AUTH)
          },
          metadata: metadata.get(identity.id) ?? []
        }
      ];
    });
  }
}
