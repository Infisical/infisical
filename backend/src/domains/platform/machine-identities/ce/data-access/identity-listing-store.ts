import { Knex } from "knex";

import { AccessScope, IdentityAuthMethod, MembershipsSchema, TableName } from "@app/db/schemas";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { selectAllTableCols, sqlNestRelationships } from "@app/lib/knex";
import { buildKnexFilterForSearchResource } from "@app/lib/search-resource/db";
import { OrderByDirection } from "@app/lib/types";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { TIdentityRecord } from "../models/identity";
import {
  OrgIdentityOrderBy,
  OrgIdentitySearchOrderBy,
  SearchIdentitiesScope,
  TAvailableIdentity,
  TIdentityDetails,
  TIdentityListingStore,
  TIdentityMembershipDetails,
  TIdentityMembershipScope,
  TIdentityMembershipView,
  TIdentityProjectMembership,
  TIdentityRootOrg,
  TIdentitySearchFilter,
  TIdentityWithMetadata,
  TOrgIdentityMembership,
  TOrgMemberIdentity,
  TPage,
  TProjectIdentityMember,
  TProjectIdentityMemberFilter,
  TScopedIdentityMembership,
  TScopedIdentityRef,
  TScopedIdentitySearch
} from "../services/dependencies";

// In the order the API lists an identity's auth methods.
const AUTH_METHOD_TABLES = [
  { alias: "uaId", table: TableName.IdentityUniversalAuth, method: IdentityAuthMethod.UNIVERSAL_AUTH },
  { alias: "gcpId", table: TableName.IdentityGcpAuth, method: IdentityAuthMethod.GCP_AUTH },
  { alias: "alicloudId", table: TableName.IdentityAliCloudAuth, method: IdentityAuthMethod.ALICLOUD_AUTH },
  { alias: "awsId", table: TableName.IdentityAwsAuth, method: IdentityAuthMethod.AWS_AUTH },
  { alias: "kubernetesId", table: TableName.IdentityKubernetesAuth, method: IdentityAuthMethod.KUBERNETES_AUTH },
  { alias: "ociId", table: TableName.IdentityOciAuth, method: IdentityAuthMethod.OCI_AUTH },
  { alias: "oidcId", table: TableName.IdentityOidcAuth, method: IdentityAuthMethod.OIDC_AUTH },
  { alias: "azureId", table: TableName.IdentityAzureAuth, method: IdentityAuthMethod.AZURE_AUTH },
  { alias: "tokenId", table: TableName.IdentityTokenAuth, method: IdentityAuthMethod.TOKEN_AUTH },
  { alias: "jwtId", table: TableName.IdentityJwtAuth, method: IdentityAuthMethod.JWT_AUTH },
  { alias: "ldapId", table: TableName.IdentityLdapAuth, method: IdentityAuthMethod.LDAP_AUTH },
  { alias: "tlsCertId", table: TableName.IdentityTlsCertAuth, method: IdentityAuthMethod.TLS_CERT_AUTH },
  { alias: "spiffeId", table: TableName.IdentitySpiffeAuth, method: IdentityAuthMethod.SPIFFE_AUTH }
] as const;

type TAuthMethodTable = (typeof AUTH_METHOD_TABLES)[number];

// The v1 search never joined TLS Cert Auth, so it never lists it; kept so the response does not change.
const AUTH_METHOD_TABLES_WITHOUT_TLS_CERT = AUTH_METHOD_TABLES.filter(
  ({ method }) => method !== IdentityAuthMethod.TLS_CERT_AUTH
);

type TAuthMethodRow = Partial<Record<TAuthMethodTable["alias"], string | null>>;

const joinAuthMethods = (
  knex: Knex,
  query: Knex.QueryBuilder,
  identityIdColumn: string,
  tables: readonly TAuthMethodTable[] = AUTH_METHOD_TABLES
) => {
  tables.forEach(({ table }) => {
    void query.leftJoin(table, identityIdColumn, `${table}.identityId`);
  });
  void query.select(tables.map(({ alias, table }) => knex.ref("id").withSchema(table).as(alias)));
};

const authMethodsOf = (row: TAuthMethodRow): IdentityAuthMethod[] =>
  AUTH_METHOD_TABLES.filter(({ alias }) => Boolean(row[alias])).map(({ method }) => method);

const toSearchScope = (scope: string): SearchIdentitiesScope => {
  switch (scope) {
    case AccessScope.Organization:
      return SearchIdentitiesScope.OrganizationScope;
    case AccessScope.Project:
      return SearchIdentitiesScope.ProjectScope;
    default:
      throw new Error(`Unexpected membership scope for identity search: ${scope}`);
  }
};

const filterBySearch = (query: Knex.QueryBuilder, searchFilter: TIdentitySearchFilter, roleColumns: string[]) => {
  buildKnexFilterForSearchResource(query, searchFilter, (attr) => {
    switch (attr) {
      case "role":
        return roleColumns;
      case "name":
        return `${TableName.Identity}.name`;
      default:
        throw new RuleViolationError({ message: `Invalid ${String(attr)} provided` });
    }
  });
};

const metadataChild = {
  key: "metadataId" as const,
  label: "metadata" as const,
  mapper: ({
    metadataId,
    metadataKey,
    metadataValue
  }: {
    metadataId: string;
    metadataKey: string;
    metadataValue: string;
  }) => ({ id: metadataId, key: metadataKey, value: metadataValue })
};

const selectMetadata = (knex: Knex) => [
  knex.ref("id").withSchema(TableName.IdentityMetadata).as("metadataId"),
  knex.ref("key").withSchema(TableName.IdentityMetadata).as("metadataKey"),
  knex.ref("value").withSchema(TableName.IdentityMetadata).as("metadataValue")
];

const selectCustomRole = (knex: Knex) => [
  knex.ref("id").as("crId").withSchema(TableName.Role),
  knex.ref("name").as("crName").withSchema(TableName.Role),
  knex.ref("slug").as("crSlug").withSchema(TableName.Role),
  knex.ref("description").as("crDescription").withSchema(TableName.Role),
  knex.ref("permissions").as("crPermission").withSchema(TableName.Role)
];

type TOrgMembershipRow = TAuthMethodRow & {
  id: string;
  role: string;
  roleId: string | null;
  orgId: string;
  identityOrgId: string;
  identityId: string;
  identityName: string;
  hasDeleteProtection: boolean;
  lastLoginAuthMethod: string | null;
  lastLoginTime: Date | null;
  createdAt: Date;
  updatedAt: Date;
  crId: string | null;
  crName: string;
  crSlug: string;
  crDescription: string | null;
  crPermission: unknown;
  metadataId: string;
  metadataKey: string;
  metadataValue: string;
  total_count?: string;
};

const nestOrgMemberships = (rows: TOrgMembershipRow[]): TOrgIdentityMembership[] =>
  sqlNestRelationships({
    data: rows,
    key: "id",
    parentMapper: (row) => ({
      id: row.id,
      identityId: row.identityId,
      orgId: row.orgId,
      role: row.role,
      roleId: row.roleId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastLoginAuthMethod: row.lastLoginAuthMethod,
      lastLoginTime: row.lastLoginTime,
      customRole: row.roleId
        ? {
            id: row.crId as string,
            name: row.crName,
            slug: row.crSlug,
            permissions: row.crPermission,
            description: row.crDescription
          }
        : undefined,
      identity: {
        id: row.identityId,
        name: row.identityName,
        hasDeleteProtection: row.hasDeleteProtection,
        orgId: row.identityOrgId,
        authMethods: authMethodsOf(row)
      }
    }),
    childrenMapper: [metadataChild]
  });

type TMembershipIdentityRow = TAuthMethodRow &
  Record<string, unknown> & {
    id: string;
    identityId: string;
    identityName: string;
    identityOrgId: string;
    identityProjectId: string | null;
    identityHasDeleteProtection: boolean;
    roleSlug: string | null;
    roleName: string | null;
    membershipRoleId: string;
    membershipRole: string;
    membershipRoleTemporaryMode: string | null;
    membershipRoleIsTemporary: boolean;
    membershipRoleTemporaryRange: string | null;
    membershipRoleTemporaryAccessStartTime: Date | null;
    membershipRoleTemporaryAccessEndTime: Date | null;
    membershipRoleCreatedAt: Date;
    membershipRoleUpdatedAt: Date;
  };

const selectMembershipIdentity = (knex: Knex) => [
  knex.ref("name").withSchema(TableName.Identity).as("identityName"),
  knex.ref("id").withSchema(TableName.Identity).as("identityId"),
  knex.ref("orgId").withSchema(TableName.Identity).as("identityOrgId"),
  knex.ref("projectId").withSchema(TableName.Identity).as("identityProjectId"),
  knex.ref("hasDeleteProtection").withSchema(TableName.Identity).as("identityHasDeleteProtection")
];

const selectMembershipRole = (knex: Knex) => [
  knex.ref("slug").withSchema(TableName.Role).as("roleSlug"),
  knex.ref("name").withSchema(TableName.Role).as("roleName"),
  knex.ref("id").withSchema(TableName.MembershipRole).as("membershipRoleId"),
  knex.ref("role").withSchema(TableName.MembershipRole).as("membershipRole"),
  knex.ref("temporaryMode").withSchema(TableName.MembershipRole).as("membershipRoleTemporaryMode"),
  knex.ref("isTemporary").withSchema(TableName.MembershipRole).as("membershipRoleIsTemporary"),
  knex.ref("temporaryRange").withSchema(TableName.MembershipRole).as("membershipRoleTemporaryRange"),
  knex
    .ref("temporaryAccessStartTime")
    .withSchema(TableName.MembershipRole)
    .as("membershipRoleTemporaryAccessStartTime"),
  knex.ref("temporaryAccessEndTime").withSchema(TableName.MembershipRole).as("membershipRoleTemporaryAccessEndTime"),
  knex.ref("createdAt").withSchema(TableName.MembershipRole).as("membershipRoleCreatedAt"),
  knex.ref("updatedAt").withSchema(TableName.MembershipRole).as("membershipRoleUpdatedAt")
];

const membershipIdentityOf = (row: TMembershipIdentityRow) => ({
  name: row.identityName,
  id: row.identityId,
  hasDeleteProtection: row.identityHasDeleteProtection,
  orgId: row.identityOrgId,
  projectId: row.identityProjectId,
  authMethods: authMethodsOf(row)
});

const membershipRoleChild = {
  key: "membershipRoleId" as const,
  label: "roles" as const,
  mapper: (row: TMembershipIdentityRow) => ({
    id: row.membershipRoleId,
    role: row.membershipRole,
    customRoleSlug: row.roleSlug,
    customRoleName: row.roleName,
    temporaryRange: row.membershipRoleTemporaryRange,
    temporaryMode: row.membershipRoleTemporaryMode,
    temporaryAccessStartTime: row.membershipRoleTemporaryAccessStartTime,
    temporaryAccessEndTime: row.membershipRoleTemporaryAccessEndTime,
    isTemporary: row.membershipRoleIsTemporary,
    createdAt: row.membershipRoleCreatedAt,
    updatedAt: row.membershipRoleUpdatedAt
  })
};

// Reads tables other domains own (see ../../AGENTS.md, "Declared reads"). Read-only.
export class IdentityListingStore implements TIdentityListingStore {
  constructor(private readonly connection: TStoreConnection) {}

  async listOrgIdentityMemberships(
    {
      orgId,
      identityId,
      limit,
      offset = 0,
      orderBy = OrgIdentityOrderBy.Name,
      orderDirection = OrderByDirection.ASC,
      search
    }: TPage & {
      orgId: string;
      identityId?: string;
      orderBy?: OrgIdentityOrderBy;
      orderDirection?: OrderByDirection;
      search?: string;
    },
    options?: TReadOptions
  ): Promise<TOrgIdentityMembership[]> {
    try {
      const knex = this.connection.reader(options);
      // Paged on identities first, then joined to roles and metadata, so the page counts identities, not rows. Ordered
      // by an identities column: Role here sorts nothing useful, as it always has.
      const paginatedIdentity = knex(TableName.Identity)
        .join(TableName.Membership, `${TableName.Membership}.actorIdentityId`, `${TableName.Identity}.id`)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .whereNotNull(`${TableName.Membership}.actorIdentityId`)
        .whereNull(`${TableName.Identity}.projectId`)
        .orderBy(`${TableName.Identity}.${orderBy}`, orderDirection)
        .select(
          selectAllTableCols(TableName.Membership),
          knex.ref("name").withSchema(TableName.Identity).as("identityName"),
          knex.ref("hasDeleteProtection").withSchema(TableName.Identity),
          knex.ref("orgId").withSchema(TableName.Identity)
        )
        .as("paginatedIdentity");
      if (identityId) void paginatedIdentity.where(`${TableName.Membership}.actorIdentityId`, identityId);
      if (search?.length) {
        void paginatedIdentity.whereILike(`${TableName.Identity}.name`, `%${sanitizeSqlLikeString(search)}%`);
      }
      if (limit) void paginatedIdentity.offset(offset).limit(limit);

      const query = knex
        .from(paginatedIdentity)
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, "paginatedIdentity.id")
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .leftJoin(
          TableName.IdentityMetadata,
          "paginatedIdentity.actorIdentityId",
          `${TableName.IdentityMetadata}.identityId`
        )
        .select(
          knex.ref("id").withSchema("paginatedIdentity"),
          knex.ref("role").withSchema(TableName.MembershipRole),
          knex.ref("customRoleId").withSchema(TableName.MembershipRole).as("roleId"),
          knex.ref("scopeOrgId").withSchema("paginatedIdentity").as("orgId"),
          knex.ref("lastLoginAuthMethod").withSchema("paginatedIdentity"),
          knex.ref("orgId").withSchema("paginatedIdentity").as("identityOrgId"),
          knex.ref("lastLoginTime").withSchema("paginatedIdentity"),
          knex.ref("createdAt").withSchema("paginatedIdentity"),
          knex.ref("updatedAt").withSchema("paginatedIdentity"),
          knex.ref("actorIdentityId").withSchema("paginatedIdentity").as("identityId"),
          knex.ref("identityName").withSchema("paginatedIdentity"),
          knex.ref("hasDeleteProtection").withSchema("paginatedIdentity"),
          ...selectCustomRole(knex),
          ...selectMetadata(knex)
        );
      joinAuthMethods(knex, query, "paginatedIdentity.actorIdentityId");
      if (orderBy === OrgIdentityOrderBy.Name) void query.orderBy("identityName", orderDirection);

      return nestOrgMemberships((await query) as TOrgMembershipRow[]);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListOrgIdentityMemberships" });
    }
  }

  // Counts project-owned identities too, unlike the listing; the v1 total has always done so.
  async countOrgIdentityMemberships(
    { orgId, search }: { orgId: string; search?: string },
    options?: TReadOptions
  ): Promise<number> {
    try {
      const query = this.connection
        .reader(options)(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .whereNotNull(`${TableName.Membership}.actorIdentityId`)
        .join(TableName.Identity, `${TableName.Membership}.actorIdentityId`, `${TableName.Identity}.id`)
        .count("* as count");
      if (search?.length) void query.whereILike(`${TableName.Identity}.name`, `%${sanitizeSqlLikeString(search)}%`);
      const [row] = (await query) as unknown as { count: string | number }[];
      return toCount(row?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountOrgIdentityMemberships" });
    }
  }

  async searchOrgIdentityMemberships(
    {
      orgId,
      limit,
      offset = 0,
      orderBy = OrgIdentityOrderBy.Name,
      orderDirection = OrderByDirection.ASC,
      searchFilter
    }: TPage & {
      orgId: string;
      orderBy?: OrgIdentityOrderBy;
      orderDirection?: OrderByDirection;
      searchFilter?: TIdentitySearchFilter;
    },
    options?: TReadOptions
  ): Promise<{ docs: TOrgIdentityMembership[]; totalCount: number }> {
    try {
      const knex = this.connection.reader(options);
      const searchQuery = knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .whereNotNull(`${TableName.Membership}.actorIdentityId`)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .join(TableName.Identity, `${TableName.Identity}.id`, `${TableName.Membership}.actorIdentityId`)
        .whereNull(`${TableName.Identity}.projectId`)
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .orderBy(
          orderBy === OrgIdentityOrderBy.Role
            ? `${TableName.MembershipRole}.${orderBy}`
            : `${TableName.Identity}.${orderBy}`,
          orderDirection
        )
        .select(`${TableName.Membership}.id`)
        .select(
          knex.raw(
            `count(${TableName.Membership}."actorIdentityId") OVER(PARTITION BY ${TableName.Membership}."scopeOrgId") as total_count`
          )
        )
        .as("searchedIdentities");
      if (searchFilter) {
        filterBySearch(searchQuery, searchFilter, [`${TableName.Role}.slug`, `${TableName.MembershipRole}.role`]);
      }
      if (limit) void searchQuery.offset(offset).limit(limit);

      const query = knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .whereNotNull(`${TableName.Membership}.actorIdentityId`)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .join(searchQuery, `${TableName.Membership}.id`, "searchedIdentities.id")
        .join(TableName.Identity, `${TableName.Membership}.actorIdentityId`, `${TableName.Identity}.id`)
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .leftJoin(
          TableName.IdentityMetadata,
          `${TableName.Membership}.actorIdentityId`,
          `${TableName.IdentityMetadata}.identityId`
        )
        .select(
          knex.ref("id").withSchema(TableName.Membership),
          knex.ref("total_count").withSchema("searchedIdentities"),
          knex.ref("role").withSchema(TableName.MembershipRole),
          knex.ref("customRoleId").withSchema(TableName.MembershipRole).as("roleId"),
          knex.ref("scopeOrgId").withSchema(TableName.Membership).as("orgId"),
          knex.ref("createdAt").withSchema(TableName.Membership),
          knex.ref("updatedAt").withSchema(TableName.Membership),
          knex.ref("lastLoginAuthMethod").withSchema(TableName.Membership),
          knex.ref("lastLoginTime").withSchema(TableName.Membership),
          knex.ref("actorIdentityId").withSchema(TableName.Membership).as("identityId"),
          knex.ref("name").withSchema(TableName.Identity).as("identityName"),
          knex.ref("hasDeleteProtection").withSchema(TableName.Identity),
          knex.ref("orgId").withSchema(TableName.Identity).as("identityOrgId"),
          ...selectCustomRole(knex),
          ...selectMetadata(knex)
        );
      joinAuthMethods(knex, query, `${TableName.Membership}.actorIdentityId`, AUTH_METHOD_TABLES_WITHOUT_TLS_CERT);
      if (orderBy === OrgIdentityOrderBy.Name) {
        void query.orderBy("identityName", orderDirection);
      } else if (orderBy === OrgIdentityOrderBy.Role) {
        void query.orderByRaw(`CASE WHEN ??.role = ? THEN ??.slug ELSE ??.role END ?`, [
          TableName.MembershipRole,
          "custom",
          TableName.Role,
          TableName.MembershipRole,
          knex.raw(orderDirection)
        ]);
      }

      const rows = (await query) as TOrgMembershipRow[];
      return { docs: nestOrgMemberships(rows), totalCount: toCount(rows[0]?.total_count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "SearchOrgIdentityMemberships" });
    }
  }

  async searchScopedIdentityMemberships(
    {
      limit,
      offset = 0,
      orderBy = OrgIdentitySearchOrderBy.Name,
      orderDirection = OrderByDirection.ASC,
      searchFilter,
      ...search
    }: TPage & TScopedIdentitySearch & { orderBy?: OrgIdentitySearchOrderBy; orderDirection?: OrderByDirection },
    options?: TReadOptions
  ): Promise<{ docs: TScopedIdentityMembership[]; totalCount: number }> {
    try {
      const knex = this.connection.reader(options);
      // Logins stamp only the identity's org row in its own org (Identity.orgId), so a project row, or a sub-org row of a
      // root-org identity, falls back to it.
      const lastLoginFallback = (column: "lastLoginTime" | "lastLoginAuthMethod", outputAlias: string) =>
        knex.raw(
          `COALESCE(??.??, (SELECT om.?? FROM ?? AS om WHERE om.?? = ??.?? AND om.?? = ? AND om.?? = ??.??)) as ??`,
          [
            TableName.Membership,
            column,
            column,
            TableName.Membership,
            "actorIdentityId",
            TableName.Membership,
            "actorIdentityId",
            "scope",
            AccessScope.Organization,
            "scopeOrgId",
            TableName.Identity,
            "orgId",
            outputAlias
          ]
        );
      const direction = orderDirection === OrderByDirection.ASC ? "ASC" : "DESC";

      const searchedMemberships = knex(TableName.Membership)
        .join(TableName.Identity, `${TableName.Identity}.id`, `${TableName.Membership}.actorIdentityId`)
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .where((qb) => IdentityListingStore.scopeFilter(knex, qb, search))
        .groupBy(
          `${TableName.Membership}.id`,
          `${TableName.Identity}.name`,
          `${TableName.Identity}.orgId`,
          `${TableName.Membership}.lastLoginTime`
        )
        .select(`${TableName.Membership}.id`)
        .select(knex.ref("name").withSchema(TableName.Identity).as("identityName"))
        .select(lastLoginFallback("lastLoginTime", "lastLoginSort"))
        .select(
          knex.raw(`MIN(COALESCE(??, ??)) as "roleSort"`, [
            `${TableName.Role}.slug`,
            `${TableName.MembershipRole}.role`
          ])
        )
        .select(knex.raw(`COUNT(*) OVER() as total_count`));
      if (searchFilter) {
        filterBySearch(searchedMemberships, searchFilter, [
          `${TableName.Role}.name`,
          `${TableName.Role}.slug`,
          `${TableName.MembershipRole}.role`
        ]);
      }
      if (orderBy === OrgIdentitySearchOrderBy.Role) {
        void searchedMemberships.orderBy("roleSort", orderDirection, "last");
      } else if (orderBy === OrgIdentitySearchOrderBy.LastLogin) {
        void searchedMemberships.orderBy("lastLoginSort", orderDirection, "last");
      } else {
        void searchedMemberships.orderByRaw(`LOWER(??) ${direction}`, [`${TableName.Identity}.name`]);
      }
      // Breaks ties so pages don't overlap.
      void searchedMemberships.orderBy(`${TableName.Membership}.id`, "asc");
      if (limit) void searchedMemberships.offset(offset).limit(limit);

      const query = knex(TableName.Membership)
        .join(searchedMemberships.as("searchedMemberships"), `${TableName.Membership}.id`, "searchedMemberships.id")
        .join(TableName.Identity, `${TableName.Identity}.id`, `${TableName.Membership}.actorIdentityId`)
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .leftJoin(TableName.Project, `${TableName.Project}.id`, `${TableName.Membership}.scopeProjectId`)
        .select(
          knex.ref("id").withSchema(TableName.Membership),
          knex.ref("scope").withSchema(TableName.Membership).as("membershipScope"),
          knex.ref("scopeOrgId").withSchema(TableName.Membership).as("orgId"),
          knex.ref("scopeProjectId").withSchema(TableName.Membership).as("scopeProjectId"),
          knex.ref("total_count").withSchema("searchedMemberships"),
          knex.ref("createdAt").withSchema(TableName.Membership),
          knex.ref("updatedAt").withSchema(TableName.Membership),
          knex.ref("actorIdentityId").withSchema(TableName.Membership).as("identityId"),
          knex.ref("name").withSchema(TableName.Identity).as("identityName"),
          knex.ref("hasDeleteProtection").withSchema(TableName.Identity),
          knex.ref("orgId").withSchema(TableName.Identity).as("identityOrgId"),
          knex.ref("id").withSchema(TableName.MembershipRole).as("membershipRoleId"),
          knex.ref("role").withSchema(TableName.MembershipRole),
          knex.ref("customRoleId").withSchema(TableName.MembershipRole).as("roleId"),
          knex.ref("isTemporary").withSchema(TableName.MembershipRole),
          knex.ref("temporaryMode").withSchema(TableName.MembershipRole),
          knex.ref("temporaryRange").withSchema(TableName.MembershipRole),
          knex.ref("temporaryAccessStartTime").withSchema(TableName.MembershipRole),
          knex.ref("temporaryAccessEndTime").withSchema(TableName.MembershipRole),
          knex.ref("id").as("projectIdRef").withSchema(TableName.Project),
          knex.ref("name").as("projectName").withSchema(TableName.Project),
          knex.ref("slug").as("projectSlug").withSchema(TableName.Project),
          knex.ref("type").as("projectType").withSchema(TableName.Project),
          knex.ref("name").as("crName").withSchema(TableName.Role),
          knex.ref("slug").as("crSlug").withSchema(TableName.Role),
          knex.ref("description").as("crDescription").withSchema(TableName.Role),
          lastLoginFallback("lastLoginTime", "lastLoginTime"),
          lastLoginFallback("lastLoginAuthMethod", "lastLoginAuthMethod")
        );
      joinAuthMethods(knex, query, `${TableName.Membership}.actorIdentityId`);
      if (orderBy === OrgIdentitySearchOrderBy.Role) {
        void query.orderBy("searchedMemberships.roleSort", orderDirection, "last");
      } else if (orderBy === OrgIdentitySearchOrderBy.LastLogin) {
        void query.orderBy("searchedMemberships.lastLoginSort", orderDirection, "last");
      } else {
        void query.orderByRaw(`LOWER(??) ${direction}`, ["searchedMemberships.identityName"]);
      }
      void query.orderBy("searchedMemberships.id", "asc");

      type TRow = TAuthMethodRow & {
        id: string;
        membershipScope: string;
        orgId: string;
        scopeProjectId: string | null;
        total_count: string;
        createdAt: Date;
        updatedAt: Date;
        identityId: string;
        identityName: string;
        hasDeleteProtection: boolean;
        identityOrgId: string;
        membershipRoleId: string;
        role: string;
        roleId: string | null;
        isTemporary: boolean;
        temporaryMode: string | null;
        temporaryRange: string | null;
        temporaryAccessStartTime: Date | null;
        temporaryAccessEndTime: Date | null;
        projectIdRef: string | null;
        projectName: string;
        projectSlug: string;
        projectType: string;
        crName: string | null;
        crSlug: string | null;
        crDescription: string | null;
        lastLoginTime: Date | null;
        lastLoginAuthMethod: string | null;
      };
      const rows = (await query) as TRow[];
      const docs = sqlNestRelationships({
        data: rows,
        key: "id",
        parentMapper: (row) => ({
          id: row.id,
          identityId: row.identityId,
          scope: toSearchScope(row.membershipScope),
          orgId: row.orgId,
          projectId: row.scopeProjectId,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          lastLoginTime: row.lastLoginTime,
          lastLoginAuthMethod: row.lastLoginAuthMethod,
          project: row.projectIdRef
            ? { id: row.projectIdRef, name: row.projectName, slug: row.projectSlug, type: row.projectType }
            : null,
          identity: {
            id: row.identityId,
            name: row.identityName,
            hasDeleteProtection: row.hasDeleteProtection,
            orgId: row.identityOrgId,
            authMethods: authMethodsOf(row)
          }
        }),
        childrenMapper: [
          {
            key: "membershipRoleId",
            label: "roles" as const,
            mapper: (row: TRow) => ({
              id: row.membershipRoleId,
              role: row.role,
              customRoleId: row.roleId,
              customRoleName: row.crName ?? null,
              customRoleSlug: row.crSlug ?? null,
              customRoleDescription: row.crDescription ?? null,
              isTemporary: row.isTemporary,
              temporaryMode: row.temporaryMode,
              temporaryRange: row.temporaryRange,
              temporaryAccessStartTime: row.temporaryAccessStartTime,
              temporaryAccessEndTime: row.temporaryAccessEndTime
            })
          }
        ]
      });
      return { docs, totalCount: toCount(rows[0]?.total_count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "SearchScopedIdentityMemberships" });
    }
  }

  async countScopedIdentityMemberships(
    { searchFilter, ...search }: TScopedIdentitySearch,
    options?: TReadOptions
  ): Promise<{ organization?: number; project?: number }> {
    try {
      const includeOrg = search.scope.includes(SearchIdentitiesScope.OrganizationScope);
      const includeProject = search.scope.includes(SearchIdentitiesScope.ProjectScope);
      if (!includeOrg && !includeProject) return { organization: undefined, project: undefined };

      const knex = this.connection.reader(options);
      const query = IdentityListingStore.scopedMemberships(knex, search, searchFilter);
      const rows = (await query
        .groupBy(`${TableName.Membership}.scope`)
        .select(knex.ref("scope").withSchema(TableName.Membership).as("scope"))
        .select(knex.raw(`COUNT(DISTINCT ??) as count`, [`${TableName.Membership}.id`]))) as {
        scope: string;
        count: string;
      }[];

      const counts: { organization?: number; project?: number } = {};
      if (includeOrg) counts.organization = 0;
      if (includeProject) counts.project = 0;
      rows.forEach((row) => {
        if (row.scope === AccessScope.Organization && includeOrg) counts.organization = toCount(row.count);
        else if (row.scope === AccessScope.Project && includeProject) counts.project = toCount(row.count);
      });
      return counts;
    } catch (error) {
      throw new DatabaseError({ error, name: "CountScopedIdentityMemberships" });
    }
  }

  async listScopedIdentityRefs(
    { searchFilter, ...search }: TScopedIdentitySearch,
    options?: TReadOptions
  ): Promise<TScopedIdentityRef[]> {
    try {
      const knex = this.connection.reader(options);
      // DISTINCT on the membership collapses its role rows, so this counts what countScopedIdentityMemberships does.
      const rows = (await IdentityListingStore.scopedMemberships(knex, search, searchFilter).distinct(
        knex.ref("id").withSchema(TableName.Membership).as("id"),
        knex.ref("actorIdentityId").withSchema(TableName.Membership).as("identityId"),
        knex.ref("scope").withSchema(TableName.Membership).as("membershipScope"),
        knex.ref("scopeProjectId").withSchema(TableName.Membership).as("projectId")
      )) as { id: string; identityId: string; membershipScope: string; projectId: string | null }[];
      return rows.map((row) => ({
        id: row.id,
        identityId: row.identityId,
        scope: toSearchScope(row.membershipScope),
        projectId: row.projectId
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListScopedIdentityRefs" });
    }
  }

  async findIdentityDetails(
    { identityId, orgId, projectId }: { identityId: string; orgId: string; projectId: string | null },
    options?: TReadOptions
  ): Promise<TIdentityDetails | null> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Identity)
        .leftJoin(TableName.IdentityMetadata, `${TableName.Identity}.id`, `${TableName.IdentityMetadata}.identityId`)
        .where(`${TableName.Identity}.id`, identityId)
        .where(`${TableName.Identity}.orgId`, orgId)
        .where((qb) => {
          if (projectId) void qb.where(`${TableName.Identity}.projectId`, projectId);
          else void qb.whereNull(`${TableName.Identity}.projectId`);
        })
        .select(selectAllTableCols(TableName.Identity), ...selectMetadata(knex));
      joinAuthMethods(knex, query, `${TableName.Identity}.id`);

      type TRow = TIdentityRecord & TAuthMethodRow & { metadataId: string; metadataKey: string; metadataValue: string };
      const [doc] = sqlNestRelationships({
        data: (await query) as TRow[],
        key: "id",
        parentMapper: (row) => ({ ...IdentityListingStore.identityRecordOf(row), authMethods: authMethodsOf(row) }),
        childrenMapper: [metadataChild]
      });
      return doc ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityDetails" });
    }
  }

  async findOrgMemberIdentity(
    { identityId, orgId }: { identityId: string; orgId: string },
    options?: TReadOptions
  ): Promise<TOrgMemberIdentity | null> {
    if (!isUuidV4(identityId)) return null;
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Identity)
        .join(TableName.Membership, `${TableName.Membership}.actorIdentityId`, `${TableName.Identity}.id`)
        .where(`${TableName.Identity}.id`, identityId)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .whereExists((qb) => {
          void qb
            .select(knex.raw("1"))
            .from(TableName.MembershipRole)
            .whereRaw(`"${TableName.MembershipRole}"."membershipId" = "${TableName.Membership}"."id"`);
        })
        .select(selectAllTableCols(TableName.Identity))
        .first();
      joinAuthMethods(knex, query, `${TableName.Identity}.id`);

      const row = (await query) as (TIdentityRecord & TAuthMethodRow) | undefined;
      if (!row) return null;
      return { identity: IdentityListingStore.identityRecordOf(row), authMethods: authMethodsOf(row) };
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOrgMemberIdentity" });
    }
  }

  async listIdentities(
    { orgId, projectId, limit, offset, search }: TPage & { orgId: string; projectId: string | null; search?: string },
    options?: TReadOptions
  ): Promise<{ docs: TIdentityWithMetadata[]; count: number }> {
    try {
      const knex = this.connection.reader(options);
      const baseQuery = knex(TableName.Identity)
        .where(`${TableName.Identity}.orgId`, orgId)
        .where((qb) => {
          if (projectId) void qb.where(`${TableName.Identity}.projectId`, projectId);
          else void qb.whereNull(`${TableName.Identity}.projectId`);
        });
      if (search) void baseQuery.whereILike(`${TableName.Identity}.name`, `%${sanitizeSqlLikeString(search)}%`);

      const countQuery = baseQuery.clone().count(`${TableName.Identity}.id as count`).first();
      // Limit and offset apply to the metadata-joined rows, so an identity with metadata can take more than one slot of
      // a page; the v2 list has always paged this way.
      const dataQuery = baseQuery
        .leftJoin(TableName.IdentityMetadata, `${TableName.Identity}.id`, `${TableName.IdentityMetadata}.identityId`)
        .select(selectAllTableCols(TableName.Identity), ...selectMetadata(knex));
      if (limit) void dataQuery.limit(limit);
      if (offset) void dataQuery.offset(offset);

      type TRow = TIdentityRecord & { metadataId: string; metadataKey: string; metadataValue: string };
      const [countRow, rows] = await Promise.all([
        countQuery as Promise<{ count?: string | number } | undefined>,
        dataQuery as Promise<TRow[]>
      ]);
      const docs = sqlNestRelationships({
        data: rows,
        key: "id",
        parentMapper: (row) => IdentityListingStore.identityRecordOf(row),
        childrenMapper: [metadataChild]
      });
      return { docs, count: toCount(countRow?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "ListIdentities" });
    }
  }

  async listIdentityProjectMemberships(
    {
      identityId,
      orgId,
      limit,
      offset = 0,
      search,
      orderDirection = OrderByDirection.ASC,
      excludeProjectType
    }: TPage & {
      identityId: string;
      orgId: string;
      search?: string;
      orderDirection?: OrderByDirection;
      excludeProjectType?: string;
    },
    options?: TReadOptions
  ): Promise<{ identityMemberships: TIdentityProjectMembership[]; totalCount: number }> {
    try {
      const knex = this.connection.reader(options);
      const filteredMemberships = () => {
        const qb = knex(TableName.Membership)
          .where(`${TableName.Membership}.actorIdentityId`, identityId)
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .where(`${TableName.Membership}.scopeOrgId`, orgId)
          .join(TableName.Project, `${TableName.Membership}.scopeProjectId`, `${TableName.Project}.id`)
          .whereNull(`${TableName.Project}.deleteAfter`);
        if (search) void qb.whereILike(`${TableName.Project}.name`, `%${sanitizeSqlLikeString(search)}%`);
        if (excludeProjectType) void qb.whereNot(`${TableName.Project}.type`, excludeProjectType);
        return qb;
      };
      // A membership with no role rows never shows in the listing, so the total leaves it out too.
      const countableMemberships = () =>
        filteredMemberships().whereExists((qb) => {
          void qb
            .select(knex.raw("1"))
            .from(TableName.MembershipRole)
            .whereRaw("??.?? = ??.??", [TableName.MembershipRole, "membershipId", TableName.Membership, "id"]);
        });
      const projectNameOrder = `lower(??) ${orderDirection === OrderByDirection.DESC ? "desc" : "asc"}`;

      const query = filteredMemberships()
        .join(TableName.Identity, `${TableName.Membership}.actorIdentityId`, `${TableName.Identity}.id`)
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .orderByRaw(projectNameOrder, [`${TableName.Project}.name`])
        .orderBy(`${TableName.Membership}.id`, "asc")
        .select(
          knex.ref("id").withSchema(TableName.Membership),
          knex.ref("createdAt").withSchema(TableName.Membership),
          knex.ref("updatedAt").withSchema(TableName.Membership),
          knex.ref("name").as("identityName").withSchema(TableName.Identity),
          knex.ref("hasDeleteProtection").withSchema(TableName.Identity),
          knex.ref("role").withSchema(TableName.MembershipRole),
          knex.ref("id").withSchema(TableName.MembershipRole).as("membershipRoleId"),
          knex.ref("customRoleId").withSchema(TableName.MembershipRole),
          knex.ref("name").withSchema(TableName.Role).as("customRoleName"),
          knex.ref("slug").withSchema(TableName.Role).as("customRoleSlug"),
          knex.ref("temporaryMode").withSchema(TableName.MembershipRole),
          knex.ref("isTemporary").withSchema(TableName.MembershipRole),
          knex.ref("temporaryRange").withSchema(TableName.MembershipRole),
          knex.ref("temporaryAccessStartTime").withSchema(TableName.MembershipRole),
          knex.ref("temporaryAccessEndTime").withSchema(TableName.MembershipRole),
          knex.ref("scopeProjectId").withSchema(TableName.Membership).as("projectId"),
          knex.ref("name").as("projectName").withSchema(TableName.Project),
          knex.ref("type").as("projectType").withSchema(TableName.Project)
        );
      joinAuthMethods(knex, query, `${TableName.Membership}.actorIdentityId`);

      let totalCount: number | undefined;
      if (limit !== undefined || offset > 0) {
        // The window count is taken before LIMIT/OFFSET, so it is the full total.
        const page = countableMemberships()
          .select(knex.ref("id").withSchema(TableName.Membership), knex.raw(`count(*) over () as "totalCount"`))
          .orderByRaw(projectNameOrder, [`${TableName.Project}.name`])
          .orderBy(`${TableName.Membership}.id`, "asc")
          .offset(offset);
        if (limit !== undefined) void page.limit(limit);
        const pageRows = (await page) as unknown as { id: string; totalCount: string }[];

        if (pageRows.length) {
          totalCount = toCount(pageRows[0].totalCount);
        } else if (offset > 0) {
          const countRow = (await countableMemberships().count("* as count").first()) as
            | { count?: string | number }
            | undefined;
          totalCount = toCount(countRow?.count);
        } else {
          totalCount = 0;
        }
        void query.where(
          inList(
            knex,
            `${TableName.Membership}.id`,
            pageRows.map((row) => row.id),
            "uuid"
          )
        );
      }

      type TRow = TAuthMethodRow & {
        id: string;
        createdAt: Date;
        updatedAt: Date;
        identityName: string;
        hasDeleteProtection: boolean;
        role: string;
        membershipRoleId: string;
        customRoleId: string | null;
        customRoleName: string | null;
        customRoleSlug: string | null;
        temporaryMode: string | null;
        isTemporary: boolean;
        temporaryRange: string | null;
        temporaryAccessStartTime: Date | null;
        temporaryAccessEndTime: Date | null;
        projectId: string;
        projectName: string;
        projectType: string;
      };
      const identityMemberships = sqlNestRelationships({
        data: (await query) as TRow[],
        key: "id",
        parentMapper: (row) => ({
          id: row.id,
          identityId,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          identity: {
            id: identityId,
            name: row.identityName,
            hasDeleteProtection: row.hasDeleteProtection,
            authMethods: authMethodsOf(row)
          },
          project: { id: row.projectId, name: row.projectName, type: row.projectType }
        }),
        childrenMapper: [
          {
            key: "membershipRoleId",
            label: "roles" as const,
            mapper: (row: TRow) => ({
              id: row.membershipRoleId,
              role: row.role,
              customRoleId: row.customRoleId,
              customRoleName: row.customRoleName,
              customRoleSlug: row.customRoleSlug,
              temporaryRange: row.temporaryRange,
              temporaryMode: row.temporaryMode,
              temporaryAccessEndTime: row.temporaryAccessEndTime,
              temporaryAccessStartTime: row.temporaryAccessStartTime,
              isTemporary: row.isTemporary
            })
          }
        ]
      });
      return { identityMemberships, totalCount: totalCount ?? identityMemberships.length };
    } catch (error) {
      throw new DatabaseError({ error, name: "ListIdentityProjectMemberships" });
    }
  }

  async findIdentityRootOrg(identityId: string, options?: TReadOptions): Promise<TIdentityRootOrg | undefined> {
    try {
      const knex = this.connection.reader(options);
      const [org] = (await knex(TableName.Membership)
        .where(`${TableName.Membership}.actorIdentityId`, identityId)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .join(TableName.Organization, `${TableName.Membership}.scopeOrgId`, `${TableName.Organization}.id`)
        .whereNull(`${TableName.Organization}.rootOrgId`)
        .select(
          knex.ref("id").withSchema(TableName.Organization).as("id"),
          knex.ref("name").withSchema(TableName.Organization).as("name"),
          knex.ref("slug").withSchema(TableName.Organization).as("slug"),
          knex.ref("role").withSchema(TableName.MembershipRole).as("role")
        )) as TIdentityRootOrg[];
      return org;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityRootOrg" });
    }
  }

  async listOrgProjectIds(orgId: string, options?: TReadOptions): Promise<string[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.Project)
        .where({ orgId })
        .whereNull("deleteAfter")
        .select("id")) as { id: string }[];
      return rows.map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListOrgProjectIds" });
    }
  }

  async listActorProjectIds(
    { actor, orgId }: { actor: { type: string; id: string }; orgId: string },
    options?: TReadOptions
  ): Promise<string[]> {
    try {
      const knex = this.connection.reader(options);
      const isUser = actor.type === ActorType.USER;
      const groupMembershipTable = isUser ? TableName.UserGroupMembership : TableName.IdentityGroupMembership;
      const groupIds = knex(groupMembershipTable)
        .where(`${groupMembershipTable}.${isUser ? "userId" : "identityId"}`, actor.id)
        .select(`${groupMembershipTable}.groupId`);

      const rows = (await knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .whereNotNull(`${TableName.Membership}.scopeProjectId`)
        .join(TableName.Project, `${TableName.Membership}.scopeProjectId`, `${TableName.Project}.id`)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .andWhere((qb) => {
          void qb
            .where(`${TableName.Membership}.${isUser ? "actorUserId" : "actorIdentityId"}`, actor.id)
            .orWhereIn(`${TableName.Membership}.actorGroupId`, groupIds);
        })
        .distinct(`${TableName.Membership}.scopeProjectId`)) as { scopeProjectId: string }[];
      return rows.map((row) => row.scopeProjectId);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListActorProjectIds" });
    }
  }

  async findIdentityMembership(
    { scope, identityId }: { scope: TIdentityMembershipScope; identityId: string },
    options?: TReadOptions
  ): Promise<TIdentityMembershipDetails | null> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Membership)
        .whereNotNull(`${TableName.Membership}.actorIdentityId`)
        .join(TableName.Identity, `${TableName.Identity}.id`, `${TableName.Membership}.actorIdentityId`)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .leftJoin(
          TableName.IdentityMetadata,
          `${TableName.Membership}.actorIdentityId`,
          `${TableName.IdentityMetadata}.identityId`
        )
        .where(`${TableName.Membership}.scopeOrgId`, scope.orgId)
        .where(`${TableName.Membership}.actorIdentityId`, identityId)
        .where((qb) => IdentityListingStore.membershipScopeFilter(qb, scope))
        .select(selectAllTableCols(TableName.Membership))
        .select(...selectMembershipIdentity(knex), ...selectMembershipRole(knex), ...selectMetadata(knex));
      joinAuthMethods(knex, query, `${TableName.Identity}.id`);

      type TRow = TMembershipIdentityRow & { metadataId: string; metadataKey: string; metadataValue: string };
      const [doc] = sqlNestRelationships({
        data: (await query) as TRow[],
        key: "id",
        parentMapper: (row) => ({ ...MembershipsSchema.parse(row), identity: membershipIdentityOf(row) }),
        childrenMapper: [membershipRoleChild, metadataChild]
      });
      if (!doc) return null;
      const { metadata, ...membership } = doc;
      return { ...membership, identity: { ...membership.identity, metadata } };
    } catch (error) {
      throw new DatabaseError({ error, name: "MembershipGetByIdentityId" });
    }
  }

  async pageIdentityMemberships(
    {
      scope,
      limit,
      offset,
      searchFilter
    }: TPage & { scope: TIdentityMembershipScope; searchFilter?: TIdentitySearchFilter },
    options?: TReadOptions
  ): Promise<{ docs: TIdentityMembershipView[]; totalCount: number }> {
    try {
      const knex = this.connection.reader(options);
      const page = knex(TableName.Membership)
        .whereNotNull(`${TableName.Membership}.actorIdentityId`)
        .join(TableName.Identity, `${TableName.Identity}.id`, `${TableName.Membership}.actorIdentityId`)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .distinct(`${TableName.Membership}.id`)
        .where(`${TableName.Membership}.scopeOrgId`, scope.orgId)
        .where((qb) => IdentityListingStore.membershipScopeFilter(qb, scope));
      if (searchFilter?.name || searchFilter?.role) {
        filterBySearch(
          page,
          {
            ...(searchFilter.name && { name: searchFilter.name }),
            ...(searchFilter.role && { role: searchFilter.role })
          },
          [`${TableName.Role}.slug`, `${TableName.MembershipRole}.role`]
        );
      }

      const [countRow] = (await knex.count("* as total").from(page.clone().as("distinctMemberships"))) as {
        total?: string | number;
      }[];
      if (limit) void page.limit(limit);
      if (offset) void page.offset(offset);

      const query = knex(TableName.Membership)
        .whereNotNull(`${TableName.Membership}.actorIdentityId`)
        .join(TableName.Identity, `${TableName.Identity}.id`, `${TableName.Membership}.actorIdentityId`)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .distinct(`${TableName.Membership}.id`)
        .where(`${TableName.Membership}.scopeOrgId`, scope.orgId)
        .whereIn(`${TableName.Membership}.id`, page)
        .select(selectAllTableCols(TableName.Membership))
        .select(...selectMembershipIdentity(knex), ...selectMembershipRole(knex));
      joinAuthMethods(knex, query, `${TableName.Identity}.id`);

      const docs = sqlNestRelationships({
        data: (await query) as TMembershipIdentityRow[],
        key: "id",
        parentMapper: (row) => ({
          ...MembershipsSchema.parse(row),
          identityId: row.identityId,
          identity: membershipIdentityOf(row)
        }),
        childrenMapper: [membershipRoleChild]
      });
      return { docs, totalCount: toCount(countRow?.total) };
    } catch (error) {
      throw new DatabaseError({ error, name: "MembershipfindIdentity" });
    }
  }

  async listAvailableIdentities(
    { scope, rootOrgId }: { scope: TIdentityMembershipScope; rootOrgId: string },
    options?: TReadOptions
  ): Promise<TAvailableIdentity[]> {
    try {
      const knex = this.connection.reader(options);
      const identitiesInScope = knex(TableName.Membership)
        .whereNotNull(`${TableName.Membership}.actorIdentityId`)
        .where(`${TableName.Membership}.scopeOrgId`, scope.orgId)
        .where(`${TableName.Membership}.scope`, scope.scope)
        .where((qb) => {
          if (scope.scope === AccessScope.Project) {
            void qb.where(`${TableName.Membership}.scopeProjectId`, scope.projectId);
          }
        })
        .select("actorIdentityId");
      const identityColumns = [
        knex.ref("id").withSchema(TableName.Identity),
        knex.ref("name").withSchema(TableName.Identity),
        knex.ref("hasDeleteProtection").withSchema(TableName.Identity)
      ];

      if (scope.scope === AccessScope.Project) {
        // What a project add accepts: an active direct org row, or none and an active group holding one.
        const directOrgIdentities = (activeOnly: boolean) =>
          knex(TableName.Membership)
            .where(`${TableName.Membership}.scope`, AccessScope.Organization)
            .where(`${TableName.Membership}.scopeOrgId`, scope.orgId)
            .whereNotNull(`${TableName.Membership}.actorIdentityId`)
            .where((qb) => {
              if (activeOnly) void qb.where(`${TableName.Membership}.isActive`, true);
            })
            .select("actorIdentityId");
        const activeGroupOrgIdentities = knex(TableName.IdentityGroupMembership)
          .join(
            TableName.Membership,
            `${TableName.Membership}.actorGroupId`,
            `${TableName.IdentityGroupMembership}.groupId`
          )
          .where(`${TableName.Membership}.scope`, AccessScope.Organization)
          .where(`${TableName.Membership}.scopeOrgId`, scope.orgId)
          .where(`${TableName.Membership}.isActive`, true)
          .select(`${TableName.IdentityGroupMembership}.identityId`);

        return (await knex(TableName.Identity)
          .whereNull(`${TableName.Identity}.projectId`)
          .where((qb) => {
            void qb.whereIn(`${TableName.Identity}.id`, directOrgIdentities(true)).orWhere((viaGroup) => {
              void viaGroup
                .whereIn(`${TableName.Identity}.id`, activeGroupOrgIdentities)
                .whereNotIn(`${TableName.Identity}.id`, directOrgIdentities(false));
            });
          })
          .whereNotIn(`${TableName.Identity}.id`, identitiesInScope)
          .select(identityColumns)) as TAvailableIdentity[];
      }

      return (await knex(TableName.Membership)
        .join(TableName.Identity, `${TableName.Identity}.id`, `${TableName.Membership}.actorIdentityId`)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .whereNotNull(`${TableName.Membership}.actorIdentityId`)
        .whereNull(`${TableName.Identity}.projectId`)
        .where(`${TableName.Membership}.scopeOrgId`, rootOrgId)
        .whereNotIn(`${TableName.Membership}.actorIdentityId`, identitiesInScope)
        .select(identityColumns)) as TAvailableIdentity[];
    } catch (error) {
      throw new DatabaseError({ error, name: "ListAvailableIdentities" });
    }
  }

  async listProjectIdentityMembers(
    { projectId, identityId, search, orderBy, orderDirection, limit, offset }: TPage & TProjectIdentityMemberFilter,
    options?: TReadOptions
  ): Promise<TProjectIdentityMember[]> {
    try {
      const knex = this.connection.reader(options);
      const identityPage = knex(TableName.Identity)
        .where((qb) => {
          if (search) void qb.whereILike(`${TableName.Identity}.name`, `%${sanitizeSqlLikeString(search)}%`);
        })
        .join(TableName.Membership, `${TableName.Membership}.actorIdentityId`, `${TableName.Identity}.id`)
        .where(`${TableName.Membership}.scopeProjectId`, projectId)
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .whereNotNull(`${TableName.Membership}.actorIdentityId`)
        .orderBy(`${TableName.Identity}.${orderBy ?? "name"}`, orderDirection ?? OrderByDirection.ASC)
        .select(selectAllTableCols(TableName.Identity))
        // Aliased as the table, so the outer query's identities columns read the page.
        .as(TableName.Identity);
      if (limit) void identityPage.offset(offset ?? 0).limit(limit);

      const query = knex(TableName.Membership)
        .where(`${TableName.Membership}.scopeProjectId`, projectId)
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .join(TableName.Project, `${TableName.Membership}.scopeProjectId`, `${TableName.Project}.id`)
        .join(identityPage, (on) => {
          void on.on(`${TableName.Membership}.actorIdentityId`, `${TableName.Identity}.id`);
        })
        .where((qb) => {
          if (identityId) void qb.where(`${TableName.Membership}.actorIdentityId`, identityId);
        })
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .select(
          knex.ref("id").withSchema(TableName.Membership),
          knex.ref("createdAt").withSchema(TableName.Membership),
          knex.ref("updatedAt").withSchema(TableName.Membership),
          knex.ref("id").as("identityId").withSchema(TableName.Identity),
          knex.ref("name").as("identityName").withSchema(TableName.Identity),
          knex.ref("orgId").as("identityOrgId").withSchema(TableName.Identity),
          knex.ref("projectId").as("identityProjectId").withSchema(TableName.Identity),
          knex.ref("lastLoginAuthMethod").withSchema(TableName.Membership),
          knex.ref("lastLoginTime").withSchema(TableName.Membership),
          knex.ref("role").withSchema(TableName.MembershipRole),
          knex.ref("id").withSchema(TableName.MembershipRole).as("membershipRoleId"),
          knex.ref("customRoleId").withSchema(TableName.MembershipRole),
          knex.ref("name").withSchema(TableName.Role).as("customRoleName"),
          knex.ref("slug").withSchema(TableName.Role).as("customRoleSlug"),
          knex.ref("temporaryMode").withSchema(TableName.MembershipRole),
          knex.ref("isTemporary").withSchema(TableName.MembershipRole),
          knex.ref("temporaryRange").withSchema(TableName.MembershipRole),
          knex.ref("temporaryAccessStartTime").withSchema(TableName.MembershipRole),
          knex.ref("temporaryAccessEndTime").withSchema(TableName.MembershipRole),
          knex.ref("name").as("projectName").withSchema(TableName.Project)
        );
      joinAuthMethods(knex, query, `${TableName.Identity}.id`);
      // The joins can reorder the page, so the outer query orders again.
      if (orderBy === "name") void query.orderBy(`${TableName.Identity}.${orderBy}`, orderDirection);

      type TRow = TAuthMethodRow & {
        id: string;
        createdAt: Date;
        updatedAt: Date;
        identityId: string;
        identityName: string;
        identityOrgId: string;
        identityProjectId: string | null;
        lastLoginAuthMethod: string | null;
        lastLoginTime: Date | null;
        role: string;
        membershipRoleId: string;
        customRoleId: string | null;
        customRoleName: string | null;
        customRoleSlug: string | null;
        temporaryMode: string | null;
        isTemporary: boolean;
        temporaryRange: string | null;
        temporaryAccessStartTime: Date | null;
        temporaryAccessEndTime: Date | null;
        projectName: string;
      };
      const members = sqlNestRelationships({
        data: (await query) as TRow[],
        key: "id",
        parentMapper: (row) => ({
          id: row.id,
          identityId: row.identityId,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          identity: {
            id: row.identityId,
            name: row.identityName,
            projectId: row.identityProjectId,
            orgId: row.identityOrgId,
            authMethods: authMethodsOf(row)
          },
          lastLoginAuthMethod: row.lastLoginAuthMethod,
          lastLoginTime: row.lastLoginTime,
          project: { id: projectId, name: row.projectName }
        }),
        childrenMapper: [
          {
            key: "membershipRoleId",
            label: "roles" as const,
            mapper: (row: TRow) => ({
              id: row.membershipRoleId,
              role: row.role,
              customRoleId: row.customRoleId,
              customRoleName: row.customRoleName,
              customRoleSlug: row.customRoleSlug,
              temporaryRange: row.temporaryRange,
              temporaryMode: row.temporaryMode,
              temporaryAccessEndTime: row.temporaryAccessEndTime,
              temporaryAccessStartTime: row.temporaryAccessStartTime,
              isTemporary: row.isTemporary
            })
          }
        ]
      });
      return members.map((member) => ({
        ...member,
        roles: member.roles.sort((a, b) =>
          (a.customRoleName || a.role).toLowerCase().localeCompare((b.customRoleName || b.role).toLowerCase())
        )
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "FindByProjectId" });
    }
  }

  async countProjectIdentityMembers(
    { projectId, search }: { projectId: string; search?: string },
    options?: TReadOptions
  ): Promise<number> {
    try {
      const [row] = (await this.connection
        .reader(options)(TableName.Membership)
        .where(`${TableName.Membership}.scopeProjectId`, projectId)
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .join(TableName.Project, `${TableName.Membership}.scopeProjectId`, `${TableName.Project}.id`)
        .join(TableName.Identity, `${TableName.Membership}.actorIdentityId`, `${TableName.Identity}.id`)
        .where((qb) => {
          if (search) void qb.whereILike(`${TableName.Identity}.name`, `%${sanitizeSqlLikeString(search)}%`);
        })
        .count()) as { count?: string | number }[];
      return toCount(row?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "GetCountByProjectId" });
    }
  }

  private static identityRecordOf(row: TIdentityRecord): TIdentityRecord {
    return {
      id: row.id,
      name: row.name,
      orgId: row.orgId,
      projectId: row.projectId ?? null,
      hasDeleteProtection: row.hasDeleteProtection,
      authMethod: row.authMethod ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    };
  }

  // Expects identities joined. Excludes project-owned identities from the org branch (their org row is a NoAccess
  // implementation detail) and org-owned identities from the project branch (they show under the org), so the combined
  // view lists each identity once, under its owner.
  private static scopeFilter(
    knex: Knex,
    qb: Knex.QueryBuilder,
    { orgId, scope, accessibleProjectIds }: Omit<TScopedIdentitySearch, "searchFilter">
  ) {
    const includeOrg = scope.includes(SearchIdentitiesScope.OrganizationScope);
    const includeProject = scope.includes(SearchIdentitiesScope.ProjectScope);
    void qb.whereNotNull(`${TableName.Membership}.actorIdentityId`);

    const orgBranch = (sub: Knex.QueryBuilder) => {
      void sub
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .whereNull(`${TableName.Identity}.projectId`);
    };
    const projectBranch = (sub: Knex.QueryBuilder) => {
      void sub
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .where(inList(knex, `${TableName.Membership}.scopeProjectId`, accessibleProjectIds, "text"))
        .whereNotNull(`${TableName.Identity}.projectId`);
    };

    if (includeOrg && includeProject) {
      void qb.where((nested) => {
        void nested.where((sub) => orgBranch(sub)).orWhere((sub) => projectBranch(sub));
      });
    } else if (includeOrg) {
      void qb.where((sub) => orgBranch(sub));
    } else if (includeProject) {
      void qb.where((sub) => projectBranch(sub));
    }
  }

  private static scopedMemberships(
    knex: Knex,
    search: Omit<TScopedIdentitySearch, "searchFilter">,
    searchFilter?: TIdentitySearchFilter
  ) {
    const query = knex(TableName.Membership)
      .join(TableName.Identity, `${TableName.Identity}.id`, `${TableName.Membership}.actorIdentityId`)
      .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
      .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`);
    IdentityListingStore.scopeFilter(knex, query, search);
    if (searchFilter) {
      filterBySearch(query, searchFilter, [
        `${TableName.Role}.name`,
        `${TableName.Role}.slug`,
        `${TableName.MembershipRole}.role`
      ]);
    }
    return query;
  }

  private static membershipScopeFilter(qb: Knex.QueryBuilder, scope: TIdentityMembershipScope) {
    if (scope.scope === AccessScope.Organization) {
      void qb.where(`${TableName.Membership}.scope`, AccessScope.Organization);
    } else if (scope.scope === AccessScope.Project) {
      void qb
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .where(`${TableName.Membership}.scopeProjectId`, scope.projectId);
    }
  }
}
