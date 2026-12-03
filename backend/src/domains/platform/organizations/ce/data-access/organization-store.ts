import { Knex } from "knex";

import {
  AccessScope,
  OrgMembershipRole,
  OrgMembershipStatus,
  ProjectType,
  TableName,
  TOrganizations
} from "@app/db/schemas";
import type { TActorOrg } from "@app/domains/lib/actor-context";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { groupBy, sanitizeSqlLikeString, unique } from "@app/lib/fn";
import { orgTreeIds, selectAllTableCols } from "@app/lib/knex";

import { Organization } from "../models/organization";
import {
  TListRootOrganizationsQuery,
  TOrganization,
  TOrganizationAgeAndMembers,
  TOrgMfaSettings,
  TOrganizationName,
  TOrganizationPage,
  TNewSubOrganizationRow,
  TOrganizationRow,
  TOrganizationSettings,
  TOrganizationStore,
  TOrganizationWithAuthMethod,
  TOrganizationWithSubOrgs,
  TOrgIdAndName,
  TUserOrganization
} from "../services/dependencies";

// Reads saml_configs, oidc_configs and ldap_configs, which User Federation will own.
const joinActiveSsoConfigs = (knex: Knex, query: Knex.QueryBuilder) =>
  query
    .leftJoin(TableName.SamlConfig, (qb) => {
      qb.on(`${TableName.SamlConfig}.orgId`, "=", `${TableName.Organization}.id`).andOn(
        `${TableName.SamlConfig}.isActive`,
        "=",
        knex.raw("true")
      );
    })
    .leftJoin(TableName.OidcConfig, (qb) => {
      qb.on(`${TableName.OidcConfig}.orgId`, "=", `${TableName.Organization}.id`).andOn(
        `${TableName.OidcConfig}.isActive`,
        "=",
        knex.raw("true")
      );
    })
    .leftJoin(TableName.LdapConfig, (qb) => {
      qb.on(`${TableName.LdapConfig}.orgId`, "=", `${TableName.Organization}.id`).andOn(
        `${TableName.LdapConfig}.isActive`,
        "=",
        knex.raw("true")
      );
    });

const orgAuthMethodColumn = (knex: Knex) =>
  knex.raw(`
    CASE
      WHEN ${TableName.SamlConfig}."orgId" IS NOT NULL THEN 'saml'
      WHEN ${TableName.OidcConfig}."orgId" IS NOT NULL THEN 'oidc'
      WHEN ${TableName.LdapConfig}."orgId" IS NOT NULL THEN 'ldap'
      ELSE ''
    END as "orgAuthMethod"
  `);

// Reads tables a future domain will own; see ../../AGENTS.md.
export class OrganizationStore implements TOrganizationStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findRootOrgId(orgId: string, options?: TReadOptions): Promise<string | null> {
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(TableName.Organization)
        .where("id", orgId)
        .select(knex.raw(`COALESCE("rootOrgId", "id") as "rootOrgId"`))
        .first()) as { rootOrgId?: string } | undefined;
      return row?.rootOrgId ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find root org id" });
    }
  }

  async findBySlug(slug: string, options?: TReadOptions): Promise<TOrganization | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Organization)
        .where({ slug })
        .select("id", "name", "slug")
        .first()) as TOrganization | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find organization by slug" });
    }
  }

  async findById(orgId: string, options?: TReadOptions): Promise<TOrganization | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Organization)
        .where("id", orgId)
        .select("id", "name", "slug")
        .first()) as TOrganization | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find organization" });
    }
  }

  async findActorOrg(orgId: string, options?: TReadOptions): Promise<TActorOrg | null> {
    try {
      const knex = this.connection.reader(options);
      const row = await knex(TableName.Organization)
        .joinRaw(
          `LEFT JOIN "${TableName.Organization}" AS root ON root.id = COALESCE("${TableName.Organization}"."rootOrgId", "${TableName.Organization}".id)`
        )
        .where(`${TableName.Organization}.id`, orgId)
        .select(
          knex.ref("id").withSchema(TableName.Organization),
          knex.ref("name").withSchema(TableName.Organization),
          knex.ref("rootOrgId").withSchema(TableName.Organization),
          knex.ref("parentOrgId").withSchema(TableName.Organization),
          knex.ref("shouldUseNewPrivilegeSystem").withSchema(TableName.Organization),
          knex.ref("authEnforced").withSchema("root").as("rootAuthEnforced"),
          knex.ref("googleSsoAuthEnforced").withSchema("root").as("rootGoogleSsoAuthEnforced"),
          knex.ref("bypassOrgAuthEnabled").withSchema("root").as("rootBypassOrgAuthEnabled")
        )
        .first<
          | (Pick<TOrganizations, "id" | "name" | "rootOrgId" | "parentOrgId" | "shouldUseNewPrivilegeSystem"> & {
              rootAuthEnforced: boolean | null;
              rootGoogleSsoAuthEnforced: boolean | null;
              rootBypassOrgAuthEnabled: boolean | null;
            })
          | undefined
        >();
      if (!row) return null;
      return {
        id: row.id,
        name: row.name,
        rootOrgId: row.rootOrgId ?? row.id,
        parentOrgId: row.parentOrgId ?? row.id,
        shouldUseNewPrivilegeSystem: Boolean(row.shouldUseNewPrivilegeSystem),
        ssoPolicy: {
          authEnforced: Boolean(row.rootAuthEnforced),
          googleSsoAuthEnforced: Boolean(row.rootGoogleSsoAuthEnforced),
          bypassOrgAuthEnabled: Boolean(row.rootBypassOrgAuthEnabled)
        }
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find actor organization" });
    }
  }

  async listOrgTreeNames(orgId: string, options?: TReadOptions): Promise<TOrganizationName[]> {
    try {
      const knex = this.connection.reader(options);
      return (await knex(TableName.Organization)
        .whereIn("id", orgTreeIds(knex, orgId))
        .select("id", "name", "rootOrgId")) as TOrganizationName[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List org tree names" });
    }
  }

  async listAllOrgNames(options?: TReadOptions): Promise<TOrganizationName[]> {
    try {
      return (await this.connection
        .reader(options)(TableName.Organization)
        .select("id", "name", "rootOrgId")) as TOrganizationName[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List all org names" });
    }
  }

  async listRootOrganizations(query: TListRootOrganizationsQuery, options?: TReadOptions): Promise<TOrganizationPage> {
    try {
      const knex = this.connection.reader(options);
      const base = knex(TableName.Organization).whereNull("rootOrgId");
      if (query.search) {
        const term = `%${sanitizeSqlLikeString(query.search)}%`;
        void base.where((builder) => void builder.whereILike("name", term).orWhereILike("slug", term));
      }

      const [totalRow, organizations] = await Promise.all([
        base.clone().count({ count: "*" }).first(),
        base
          .clone()
          .orderBy("name", "asc")
          .limit(query.limit)
          .offset(query.offset)
          .select("id", "name", "slug") as Promise<TOrganization[]>
      ]);

      return { organizations, totalCount: toCount((totalRow as { count?: string | number } | undefined)?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "List root organizations" });
    }
  }

  async findWithAuthMethod(orgId: string, options?: TReadOptions): Promise<TOrganizationWithAuthMethod | null> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Organization).where(`${TableName.Organization}.id`, orgId);
      const row = (await joinActiveSsoConfigs(knex, query)
        .select(selectAllTableCols(TableName.Organization))
        .select(orgAuthMethodColumn(knex))
        .first()) as TOrganizationWithAuthMethod | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find org with auth method" });
    }
  }

  async findRootWithAuthMethod(orgId: string, options?: TReadOptions): Promise<TOrganizationWithAuthMethod | null> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Organization)
        .where(`${TableName.Organization}.id`, orgId)
        .whereNull(`${TableName.Organization}.rootOrgId`);
      const row = (await joinActiveSsoConfigs(knex, query)
        .select(selectAllTableCols(TableName.Organization))
        .select(orgAuthMethodColumn(knex))
        .first()) as TOrganizationWithAuthMethod | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find org by id" });
    }
  }

  async findRootBySlugWithAuthMethod(
    slug: string,
    options?: TReadOptions
  ): Promise<TOrganizationWithAuthMethod | null> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Organization)
        .where(`${TableName.Organization}.slug`, slug)
        .whereNull(`${TableName.Organization}.rootOrgId`);
      const row = (await joinActiveSsoConfigs(knex, query)
        .select(selectAllTableCols(TableName.Organization))
        .select(orgAuthMethodColumn(knex))
        .first()) as TOrganizationWithAuthMethod | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find org by slug" });
    }
  }

  async findSubOrg(rootOrgId: string, subOrgId: string, options?: TReadOptions): Promise<TOrganizationRow | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Organization)
        .where({ rootOrgId, id: subOrgId })
        .first()) as TOrganizationRow | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find sub-organization" });
    }
  }

  async findLatestPamProjectId(orgId: string, options?: TReadOptions): Promise<string | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Project)
        .where({ orgId, type: ProjectType.PAM })
        .orderBy("createdAt", "desc")
        .select("id")
        .first()) as { id: string } | undefined;
      return row?.id ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find org PAM project" });
    }
  }

  async listUserOrganizations(userId: string, options?: TReadOptions): Promise<TUserOrganization[]> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Membership)
        .where(`${TableName.Membership}.actorUserId`, userId)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .join(TableName.Organization, `${TableName.Membership}.scopeOrgId`, `${TableName.Organization}.id`)
        .whereNull(`${TableName.Organization}.rootOrgId`);
      return (await joinActiveSsoConfigs(knex, query)
        .select(selectAllTableCols(TableName.Organization))
        .select(knex.ref("role").withSchema(TableName.MembershipRole).as("userRole"))
        .select(knex.ref("status").withSchema(TableName.Membership).as("userStatus"))
        .select(knex.ref("createdAt").withSchema(TableName.Membership).as("userJoinedAt"))
        .select(orgAuthMethodColumn(knex))) as TUserOrganization[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find all org by user id" });
    }
  }

  async listUserOrganizationsWithSubOrgs(userId: string, options?: TReadOptions): Promise<TOrganizationWithSubOrgs[]> {
    try {
      const knex = this.connection.reader(options);
      const rootQuery = knex(TableName.Organization)
        .join(TableName.Membership, (qb) => {
          void qb
            .on(`${TableName.Membership}.scopeOrgId`, "=", knex.ref("id").withSchema(TableName.Organization))
            .andOn(`${TableName.Membership}.scope`, knex.raw("?", [AccessScope.Organization]))
            .andOn(`${TableName.Membership}.actorUserId`, knex.raw("?", [userId]));
        })
        .whereNull(`${TableName.Organization}.rootOrgId`);
      const rootOrgs = (await joinActiveSsoConfigs(knex, rootQuery).select(
        selectAllTableCols(TableName.Organization),
        knex.ref("createdAt").withSchema(TableName.Membership).as("userJoinedAt"),
        orgAuthMethodColumn(knex)
      )) as (TOrganizationWithAuthMethod & { userJoinedAt: Date | null })[];
      if (!rootOrgs.length) return [];

      const userGroupIds = knex(TableName.Groups)
        .join(TableName.UserGroupMembership, `${TableName.UserGroupMembership}.groupId`, `${TableName.Groups}.id`)
        .where(`${TableName.UserGroupMembership}.userId`, userId)
        .select(knex.ref("id").withSchema(TableName.Groups));
      const subOrgs = (await knex(TableName.Organization)
        .join(TableName.Membership, (qb) => {
          void qb
            .on(`${TableName.Membership}.scopeOrgId`, "=", knex.ref("id").withSchema(TableName.Organization))
            .andOn(`${TableName.Membership}.scope`, knex.raw("?", [AccessScope.Organization]));
        })
        .whereIn(
          `${TableName.Organization}.rootOrgId`,
          rootOrgs.map((org) => org.id)
        )
        .andWhere((qb) => {
          void qb
            .where(`${TableName.Membership}.actorUserId`, userId)
            .orWhereIn(`${TableName.Membership}.actorGroupId`, userGroupIds);
        })
        .select(
          knex.ref("id").withSchema(TableName.Organization),
          knex.ref("name").withSchema(TableName.Organization),
          knex.ref("slug").withSchema(TableName.Organization),
          knex.ref("rootOrgId").withSchema(TableName.Organization),
          knex.ref("createdAt").withSchema(TableName.Membership).as("userJoinedAt")
        )) as { id: string; name: string; slug: string; rootOrgId: string; userJoinedAt: Date | null }[];

      const subOrgsByRootId = groupBy(
        unique(subOrgs, (subOrg) => subOrg.id),
        (subOrg) => subOrg.rootOrgId
      );
      return rootOrgs.map((org) => ({
        ...org,
        userJoinedAt: org.userJoinedAt ?? null,
        subOrganizations: (subOrgsByRootId[org.id] ?? []).map((subOrg) => ({
          id: subOrg.id,
          name: subOrg.name,
          slug: subOrg.slug,
          userJoinedAt: subOrg.userJoinedAt ?? null
        }))
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "List organizations with sub orgs" });
    }
  }

  // Skips orgs the creator was removed from or deactivated in, so they can still create one.
  async countJoinedRootOrgsCreatedBy(userId: string, options?: TReadOptions): Promise<number> {
    try {
      const knex = this.connection.reader(options);
      const row = await knex(TableName.Organization)
        .where(`${TableName.Organization}.createdByUserId`, userId)
        .whereNull(`${TableName.Organization}.rootOrgId`)
        .whereExists((qb) => {
          void qb
            .select(knex.raw("1"))
            .from(TableName.Membership)
            .where(`${TableName.Membership}.actorUserId`, userId)
            .where(`${TableName.Membership}.scope`, AccessScope.Organization)
            .where(`${TableName.Membership}.status`, OrgMembershipStatus.Accepted)
            .where(`${TableName.Membership}.isActive`, true)
            .whereRaw(`"${TableName.Membership}"."scopeOrgId" = "${TableName.Organization}"."id"`);
        })
        .count("*", { as: "count" })
        .first();
      return toCount((row as { count?: string | number } | undefined)?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count joined root orgs created by user id" });
    }
  }

  async findDefaultMembershipRole(orgId: string, options?: TReadOptions): Promise<string | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Organization)
        .where("id", orgId)
        .select("defaultMembershipRole")
        .first()) as { defaultMembershipRole: string } | undefined;
      return row?.defaultMembershipRole ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find organization default membership role" });
    }
  }

  async findUserTokenExpiration(orgId: string, options?: TReadOptions): Promise<string | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Organization)
        .where("id", orgId)
        .select("userTokenExpiration")
        .first()) as { userTokenExpiration?: string | null } | undefined;
      return row?.userTokenExpiration || null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find organization token expiration" });
    }
  }

  async findSettings(orgId: string, options?: TReadOptions): Promise<TOrganizationSettings | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Organization)
        .where("id", orgId)
        .select(
          "id",
          "name",
          "rootOrgId",
          "mcpEnabled",
          "userTokenExpiration",
          "enforceMfa",
          "allowedMfaMethods",
          "ssoMfaTrust",
          "requireGatewayPools"
        )
        .first()) as TOrganizationSettings | undefined;
      return row
        ? {
            ...row,
            rootOrgId: row.rootOrgId ?? null,
            userTokenExpiration: row.userTokenExpiration || null,
            allowedMfaMethods: row.allowedMfaMethods ?? null
          }
        : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find organization settings" });
    }
  }

  async findRootMfaSettings(orgId: string, options?: TReadOptions): Promise<TOrgMfaSettings | null> {
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(TableName.Organization)
        .where("id", knex(TableName.Organization).where("id", orgId).select(knex.raw('coalesce("rootOrgId", "id")')))
        .select("id", "enforceMfa", "allowedMfaMethods", "ssoMfaTrust")
        .first()) as TOrgMfaSettings | undefined;
      return row ? { ...row, allowedMfaMethods: row.allowedMfaMethods ?? null } : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find root org MFA settings" });
    }
  }

  async listMfaEnforcingRootOrgsForUser(userId: string, options?: TReadOptions): Promise<TOrgMfaSettings[]> {
    try {
      const knex = this.connection.reader(options);
      const memberOrgIds = knex(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.isActive`, true)
        .where((qb) => {
          void qb
            .where(`${TableName.Membership}.actorUserId`, userId)
            .orWhereIn(
              `${TableName.Membership}.actorGroupId`,
              knex(TableName.UserGroupMembership)
                .where(`${TableName.UserGroupMembership}.userId`, userId)
                .select(`${TableName.UserGroupMembership}.groupId`)
            );
        })
        .where((qb) => {
          void qb
            .where(`${TableName.Membership}.status`, OrgMembershipStatus.Accepted)
            .orWhereNull(`${TableName.Membership}.status`);
        })
        .select(`${TableName.Membership}.scopeOrgId`);
      const rootOrgIds = knex(TableName.Organization)
        .whereIn("id", memberOrgIds)
        .select(knex.raw('coalesce("rootOrgId", "id")'));
      const rows = (await knex(TableName.Organization)
        .whereIn("id", rootOrgIds)
        .where("enforceMfa", true)
        .select("id", "enforceMfa", "allowedMfaMethods", "ssoMfaTrust")) as TOrgMfaSettings[];
      return rows.map((row) => ({ ...row, allowedMfaMethods: row.allowedMfaMethods ?? null }));
    } catch (error) {
      throw new DatabaseError({ error, name: "List MFA enforcing root orgs for user" });
    }
  }

  async listOrgsWhereUserIsLastMember(userId: string, options?: TReadOptions): Promise<TOrgIdAndName[]> {
    try {
      const knex = this.connection.reader(options);
      const signInMembershipsOfOrgTree = (qb: Knex.QueryBuilder, alias: string) =>
        qb
          .select(knex.raw("1"))
          .from(`${TableName.Membership} as ${alias}`)
          .join(`${TableName.Organization} as ${alias}Org`, `${alias}Org.id`, `${alias}.scopeOrgId`)
          .where((orgQb) => {
            void orgQb
              .where(`${alias}Org.id`, knex.ref(`${TableName.Organization}.id`))
              .orWhere(`${alias}Org.rootOrgId`, knex.ref(`${TableName.Organization}.id`));
          })
          .where(`${alias}.scope`, AccessScope.Organization)
          .where(`${alias}.isActive`, true)
          .where((statusQb) => {
            void statusQb.whereNull(`${alias}.status`).orWhereNot(`${alias}.status`, OrgMembershipStatus.Invited);
          });

      const orgs = await knex(TableName.Membership)
        .join(TableName.Organization, `${TableName.Membership}.scopeOrgId`, `${TableName.Organization}.id`)
        .where(`${TableName.Membership}.actorUserId`, userId)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.isActive`, true)
        .whereNull(`${TableName.Organization}.rootOrgId`)
        .where((statusQb) => {
          void statusQb
            .whereNull(`${TableName.Membership}.status`)
            .orWhereNot(`${TableName.Membership}.status`, OrgMembershipStatus.Invited);
        })
        .whereNotExists((qb) => {
          void signInMembershipsOfOrgTree(qb, "direct")
            .join(`${TableName.Users} as directUser`, "directUser.id", "direct.actorUserId")
            .whereNot("direct.actorUserId", userId)
            .where("directUser.isGhost", false);
        })
        .whereNotExists((qb) => {
          void signInMembershipsOfOrgTree(qb, "viaGroup")
            .join(`${TableName.UserGroupMembership} as groupMember`, "groupMember.groupId", "viaGroup.actorGroupId")
            .join(`${TableName.Users} as groupUser`, "groupUser.id", "groupMember.userId")
            .whereNot("groupMember.userId", userId)
            .where("groupUser.isGhost", false);
        })
        .distinct(`${TableName.Organization}.id`, `${TableName.Organization}.name`);
      return orgs as TOrgIdAndName[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List orgs where user is last member" });
    }
  }

  async listOrgsWhereUserIsLastAdmin(userId: string, options?: TReadOptions): Promise<TOrganizationName[]> {
    try {
      const knex = this.connection.reader(options);
      const activeAdminMemberships = (qb: Knex.QueryBuilder, alias: string) =>
        qb
          .join(`${TableName.MembershipRole} as ${alias}Role`, `${alias}Role.membershipId`, `${alias}.id`)
          .whereNotNull(`${alias}.actorUserId`)
          .where(`${alias}.isActive`, true)
          .where(`${alias}Role.role`, OrgMembershipRole.Admin)
          .where(`${alias}Role.isTemporary`, false)
          .where(`${alias}.scope`, AccessScope.Organization);

      const orgs = await activeAdminMemberships(knex(`${TableName.Membership} as own`), "own")
        .join(TableName.Organization, `${TableName.Organization}.id`, "own.scopeOrgId")
        .where("own.actorUserId", userId)
        .where((statusQb) => {
          void statusQb.whereNull("own.status").orWhereNot("own.status", OrgMembershipStatus.Invited);
        })
        .whereNotExists((qb) => {
          void activeAdminMemberships(qb.select(knex.raw("1")).from(`${TableName.Membership} as other`), "other")
            .where("other.scopeOrgId", knex.ref("own.scopeOrgId"))
            .whereNot("other.id", knex.ref("own.id"));
        })
        .distinct(
          `${TableName.Organization}.id`,
          `${TableName.Organization}.name`,
          `${TableName.Organization}.rootOrgId`
        );
      return orgs as TOrganizationName[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List orgs where user is last admin" });
    }
  }

  // Legacy findOrgMembersByRole filters: invited admins are left out, deactivated ones are not.
  async listNotifiableAdminUserIds(orgId: string, options?: TReadOptions): Promise<string[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.Membership)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .where(`${TableName.MembershipRole}.role`, OrgMembershipRole.Admin)
        .where(`${TableName.Users}.isGhost`, false)
        .where((statusQb) => {
          void statusQb
            .whereNull(`${TableName.Membership}.status`)
            .orWhereNot(`${TableName.Membership}.status`, OrgMembershipStatus.Invited);
        })
        .select(`${TableName.Membership}.actorUserId as userId`)) as { userId: string }[];
      return rows.map((row) => row.userId);
    } catch (error) {
      throw new DatabaseError({ error, name: "List notifiable org admins" });
    }
  }

  async findAgeAndMemberCount(orgId: string, options?: TReadOptions): Promise<TOrganizationAgeAndMembers | null> {
    try {
      const knex = this.connection.reader(options);
      const org = (await knex(TableName.Organization).where("id", orgId).select("createdAt").first()) as
        | { createdAt: Date }
        | undefined;
      if (!org) return null;
      const row = await knex(TableName.Membership)
        .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.status`, OrgMembershipStatus.Accepted)
        .where(`${TableName.Membership}.isActive`, true)
        .where(`${TableName.Users}.isGhost`, false)
        .count("*", { as: "count" })
        .first();
      return {
        createdAt: org.createdAt,
        memberCount: toCount((row as { count?: string | number } | undefined)?.count)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find organization age and member count" });
    }
  }

  async insert(organization: Organization): Promise<TOrganizationRow> {
    const { id, name, slug, createdByUserId, orgWideSecretValueTrackingEnabled } = organization.toJSON();
    const insert = { id, name, slug: slug as string, createdByUserId, orgWideSecretValueTrackingEnabled };
    try {
      const [row] = (await this.connection
        .writer()(TableName.Organization)
        .insert(insert)
        .returning("*")) as TOrganizationRow[];
      return row;
    } catch (error) {
      throw new DatabaseError({ error, name: "Create organization" });
    }
  }

  async insertSubOrganization(subOrg: TNewSubOrganizationRow): Promise<TOrganizationRow> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Organization)
        // Same reason as a root org: see orgWideSecretValueTrackingEnabled in models/organization.ts.
        .insert({ orgWideSecretValueTrackingEnabled: true, ...subOrg })
        .returning("*")) as TOrganizationRow[];
      return row;
    } catch (error) {
      throw new DatabaseError({ error, name: "Create sub-organization" });
    }
  }

  async renameSubOrganization(id: string, changes: { name?: string; slug?: string }): Promise<TOrganizationRow | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Organization)
        .where({ id })
        .whereNotNull("rootOrgId")
        .update(changes)
        .returning("*")) as TOrganizationRow[];
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Rename sub-organization" });
    }
  }

  async deleteById(orgId: string): Promise<TOrganizationRow | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Organization)
        .where({ id: orgId })
        .delete()
        .returning("*")) as TOrganizationRow[];
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete organization" });
    }
  }

  async markPrivilegeSystemUpgraded(
    orgId: string,
    { initiatedByUsername, at }: { initiatedByUsername: string; at: Date }
  ): Promise<TOrganizationRow | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Organization)
        .where({ id: orgId, shouldUseNewPrivilegeSystem: false })
        .update({
          shouldUseNewPrivilegeSystem: true,
          privilegeUpgradeInitiatedAt: at,
          privilegeUpgradeInitiatedByUsername: initiatedByUsername
        })
        .returning("*")) as TOrganizationRow[];
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Update organization" });
    }
  }
}
