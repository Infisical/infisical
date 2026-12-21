import { Knex } from "knex";

import { IdentityAuthMethod, TableName } from "@app/db/schemas";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { selectAllTableCols } from "@app/lib/knex";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { TIdentityRecord } from "../models/identity";
import {
  TAvailableIdentity,
  TIdentityListingFact,
  TIdentityListingStore,
  TIdentityWithAuthMethods,
  TOrgMemberIdentity,
  TPage
} from "../services/dependencies";

// An identities row as selected here, without the xmin a save needs.
type TStoredIdentityRow = Omit<TIdentityRecord, "version">;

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

type TAuthMethodRow = Partial<Record<TAuthMethodTable["alias"], string | null>>;

const joinAuthMethods = (knex: Knex, query: Knex.QueryBuilder, identityIdColumn: string) => {
  AUTH_METHOD_TABLES.forEach(({ table }) => {
    void query.leftJoin(table, identityIdColumn, `${table}.identityId`);
  });
  void query.select(AUTH_METHOD_TABLES.map(({ alias, table }) => knex.ref("id").withSchema(table).as(alias)));
};

const authMethodsOf = (row: TAuthMethodRow): IdentityAuthMethod[] =>
  AUTH_METHOD_TABLES.filter(({ alias }) => Boolean(row[alias])).map(({ method }) => method);

// Read-only, on this domain's own tables.
export class IdentityListingStore implements TIdentityListingStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findIdentityDetails(
    { identityId, orgId, projectId }: { identityId: string; orgId: string; projectId: string | null },
    options?: TReadOptions
  ): Promise<TIdentityWithAuthMethods | null> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Identity)
        .where(`${TableName.Identity}.id`, identityId)
        .where(`${TableName.Identity}.orgId`, orgId)
        .where((qb) => {
          if (projectId) void qb.where(`${TableName.Identity}.projectId`, projectId);
          else void qb.whereNull(`${TableName.Identity}.projectId`);
        })
        .select(selectAllTableCols(TableName.Identity))
        .first();
      joinAuthMethods(knex, query, `${TableName.Identity}.id`);

      const row = (await query) as (TStoredIdentityRow & TAuthMethodRow) | undefined;
      if (!row) return null;
      return { ...IdentityListingStore.identityRecordOf(row), authMethods: authMethodsOf(row) };
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityDetails" });
    }
  }

  async findIdentityWithAuthMethods(identityId: string, options?: TReadOptions): Promise<TOrgMemberIdentity | null> {
    if (!isUuidV4(identityId)) return null;
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Identity)
        .where(`${TableName.Identity}.id`, identityId)
        .select(selectAllTableCols(TableName.Identity))
        .first();
      joinAuthMethods(knex, query, `${TableName.Identity}.id`);

      const row = (await query) as (TStoredIdentityRow & TAuthMethodRow) | undefined;
      if (!row) return null;
      return { identity: IdentityListingStore.identityRecordOf(row), authMethods: authMethodsOf(row) };
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityWithAuthMethods" });
    }
  }

  async listIdentities(
    { orgId, projectId, limit, offset, search }: TPage & { orgId: string; projectId: string | null; search?: string },
    options?: TReadOptions
  ): Promise<{ docs: TIdentityRecord[]; count: number }> {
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
      const dataQuery = baseQuery.select(selectAllTableCols(TableName.Identity));
      if (limit) void dataQuery.limit(limit);
      if (offset) void dataQuery.offset(offset);

      const [countRow, rows] = await Promise.all([
        countQuery as Promise<{ count?: string | number } | undefined>,
        dataQuery as Promise<TStoredIdentityRow[]>
      ]);
      return { docs: rows.map((row) => IdentityListingStore.identityRecordOf(row)), count: toCount(countRow?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "ListIdentities" });
    }
  }

  async listIdentityFacts(identityIds: string[], options?: TReadOptions): Promise<TIdentityListingFact[]> {
    if (!identityIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(TableName.Identity)
        .where(inList(knex, `${TableName.Identity}.id`, identityIds, "uuid"))
        .select("id", "name", "orgId", "projectId", "hasDeleteProtection", "isDisabled")) as TIdentityListingFact[];
    } catch (error) {
      throw new DatabaseError({ error, name: "ListIdentityFacts" });
    }
  }

  async listAuthMethods(identityIds: string[], options?: TReadOptions): Promise<Map<string, IdentityAuthMethod[]>> {
    if (!identityIds.length) return new Map();
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Identity)
        .where(inList(knex, `${TableName.Identity}.id`, identityIds, "uuid"))
        .select(knex.ref("id").withSchema(TableName.Identity));
      joinAuthMethods(knex, query, `${TableName.Identity}.id`);
      const rows = (await query) as (TAuthMethodRow & { id: string })[];
      return new Map(rows.map((row) => [row.id, authMethodsOf(row)]));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListAuthMethods" });
    }
  }

  async listOrgLevelIdentitiesByIds(identityIds: string[], options?: TReadOptions): Promise<TAvailableIdentity[]> {
    if (!identityIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(TableName.Identity)
        .where(inList(knex, `${TableName.Identity}.id`, identityIds, "uuid"))
        .whereNull(`${TableName.Identity}.projectId`)
        .select("id", "name", "hasDeleteProtection")) as TAvailableIdentity[];
    } catch (error) {
      throw new DatabaseError({ error, name: "ListOrgLevelIdentitiesByIds" });
    }
  }

  private static identityRecordOf(row: TStoredIdentityRow): TIdentityRecord {
    return {
      id: row.id,
      name: row.name,
      orgId: row.orgId,
      projectId: row.projectId ?? null,
      hasDeleteProtection: row.hasDeleteProtection,
      isDisabled: row.isDisabled,
      authMethod: row.authMethod ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      // Listings are read-only views: nothing saves an identity read here.
      version: null
    };
  }
}
