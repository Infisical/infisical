import { TableName, TOrganizations } from "@app/db/schemas";
import type { TActorOrg } from "@app/domains/lib/actor-context";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { orgTreeIds } from "@app/lib/knex";

import { Organization } from "../models/organization";
import {
  TListRootOrganizationsQuery,
  TOrganization,
  TOrgMfaSettings,
  TOrganizationName,
  TOrganizationPage,
  TNewSubOrganizationRow,
  TOrganizationRow,
  TOrganizationSettings,
  TOrganizationStore,
  TOrgTree
} from "../services/dependencies";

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

  async listByIds(orgIds: string[], options?: TReadOptions): Promise<TOrganization[]> {
    if (!orgIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(TableName.Organization)
        .where(inList(knex, "id", orgIds, "uuid"))
        .select("id", "name", "slug")) as TOrganization[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List orgs by ids" });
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

  async listNamesByIds(orgIds: string[], options?: TReadOptions): Promise<TOrganizationName[]> {
    if (!orgIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(TableName.Organization)
        .where(inList(knex, "id", orgIds, "uuid"))
        .select("id", "name", "rootOrgId")) as TOrganizationName[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List org names by ids" });
    }
  }

  async listRootTrees(orgIds: string[], options?: TReadOptions): Promise<TOrgTree[]> {
    if (!orgIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(`${TableName.Organization} as root`)
        .leftJoin(`${TableName.Organization} as sub`, "sub.rootOrgId", "root.id")
        .where(inList(knex, "root.id", orgIds, "uuid"))
        .whereNull("root.rootOrgId")
        .select("root.id", "root.name", knex.ref("sub.id").as("subOrgId"))) as {
        id: string;
        name: string;
        subOrgId: string | null;
      }[];
      const trees = new Map<string, TOrgTree>();
      rows.forEach(({ id, name, subOrgId }) => {
        const tree = trees.get(id) ?? { id, name, orgIds: [id] };
        if (subOrgId) tree.orgIds.push(subOrgId);
        trees.set(id, tree);
      });
      return [...trees.values()];
    } catch (error) {
      throw new DatabaseError({ error, name: "List root org trees" });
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

  async findRow(orgId: string, options?: TReadOptions): Promise<TOrganizationRow | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.Organization).where({ id: orgId }).first()) as
        | TOrganizationRow
        | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find org with auth method" });
    }
  }

  async findRootRow(orgId: string, options?: TReadOptions): Promise<TOrganizationRow | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Organization)
        .where({ id: orgId })
        .whereNull("rootOrgId")
        .first()) as TOrganizationRow | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find org by id" });
    }
  }

  async findRootRowBySlug(slug: string, options?: TReadOptions): Promise<TOrganizationRow | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Organization)
        .where({ slug })
        .whereNull("rootOrgId")
        .first()) as TOrganizationRow | undefined;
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

  async listRowsByIds(orgIds: string[], options?: TReadOptions): Promise<TOrganizationRow[]> {
    if (!orgIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(TableName.Organization).where(inList(knex, "id", orgIds, "uuid"))) as TOrganizationRow[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List orgs with auth method by ids" });
    }
  }

  async listRootOrgIdsCreatedBy(userId: string, options?: TReadOptions): Promise<string[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.Organization)
        .where({ createdByUserId: userId })
        .whereNull("rootOrgId")
        .select("id")) as { id: string }[];
      return rows.map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "List root org ids created by user id" });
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

  async listMfaEnforcingRoots(orgIds: string[], options?: TReadOptions): Promise<TOrgMfaSettings[]> {
    if (!orgIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.Organization)
        .whereIn(
          "id",
          knex(TableName.Organization)
            .where(inList(knex, "id", orgIds, "uuid"))
            .select(knex.raw('coalesce("rootOrgId", "id")'))
        )
        .where("enforceMfa", true)
        .select("id", "enforceMfa", "allowedMfaMethods", "ssoMfaTrust")) as TOrgMfaSettings[];
      return rows.map((row) => ({ ...row, allowedMfaMethods: row.allowedMfaMethods ?? null }));
    } catch (error) {
      throw new DatabaseError({ error, name: "List MFA enforcing root orgs" });
    }
  }

  async findCreatedAt(orgId: string, options?: TReadOptions): Promise<Date | null> {
    try {
      const org = (await this.connection
        .reader(options)(TableName.Organization)
        .where("id", orgId)
        .select("createdAt")
        .first()) as { createdAt: Date } | undefined;
      return org?.createdAt ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find organization creation time" });
    }
  }

  async insert(organization: Organization): Promise<TOrganizationRow> {
    const insert = organization.toJSON();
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
