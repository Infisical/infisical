import { Knex } from "knex";

import { AccessScope, IdentityAuthMethod, TableName } from "@app/db/schemas";
import { ReadFrom, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { MAX_IDENTITY_ACCESS_TOKEN_TTL_SECONDS } from "@app/services/identity-access-token/identity-access-token-types";

import { MAX_CLIENT_SECRET_TTL_SECONDS } from "../models/client-secret";
import {
  TCredentialAlertStore,
  TExpiringClientSecret,
  TExpiringCredentialScan,
  TExpiringTokenAuthToken
} from "../services/dependencies";

// Org membership alone is not enough: a root-org identity added to a sub-org is a member there, but the sub-org cannot
// see its credentials. An org-scoped alert checks only org-level identity permission, so it never surfaces a
// project-owned identity, whose reads are gated by its project.
const scopeToVisibleIdentities = (
  query: Knex.QueryBuilder,
  identityIdColumn: string,
  { orgId, projectId, identityId }: Pick<TExpiringCredentialScan, "orgId" | "projectId" | "identityId">
) => {
  void query
    .join(TableName.Membership, identityIdColumn, `${TableName.Membership}.actorIdentityId`)
    .join(TableName.Identity, identityIdColumn, `${TableName.Identity}.id`)
    .where(`${TableName.Membership}.scope`, AccessScope.Organization)
    .where(`${TableName.Membership}.scopeOrgId`, orgId)
    .where(`${TableName.Identity}.orgId`, orgId);

  if (projectId) {
    void query
      .join({ projectMembership: TableName.Membership }, identityIdColumn, "projectMembership.actorIdentityId")
      .where("projectMembership.scope", AccessScope.Project)
      .where("projectMembership.scopeProjectId", projectId)
      .where(
        (bd) =>
          void bd.whereNull(`${TableName.Identity}.projectId`).orWhere(`${TableName.Identity}.projectId`, projectId)
      );
  } else {
    void query.whereNull(`${TableName.Identity}.projectId`);
  }

  if (identityId) void query.where(identityIdColumn, identityId);
};

// The TTL is clamped inside the expression, not by a guard: under a hash join the predicate filters the whole table
// before the joins narrow it, so an unclamped value on any tenant's row would overflow and abort the scan. asOf is
// cast because an untyped bind on the left of `+ interval` resolves to `interval + interval` and fails to parse.
const expiresAtSql = (table: string, ttlColumn: string, maxSeconds: number) =>
  `${table}."createdAt" + make_interval(secs => LEAST(GREATEST(${table}."${ttlColumn}", 0), ${maxSeconds}))`;

const whereExpiresInWindow = (
  query: Knex.QueryBuilder,
  expiresAt: string,
  { asOf, alertBeforeInterval, leadInterval }: TExpiringCredentialScan
) =>
  void query
    .whereRaw(`${expiresAt} > ?::timestamptz`, [asOf])
    .whereRaw(`${expiresAt} <= ?::timestamptz + ?::interval + ?::interval`, [asOf, alertBeforeInterval, leadInterval])
    .orderByRaw(`${expiresAt} asc`);

export class CredentialAlertStore implements TCredentialAlertStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findExpiringClientSecrets(scan: TExpiringCredentialScan): Promise<TExpiringClientSecret[]> {
    try {
      const db = this.connection.reader();
      const expiresAt = expiresAtSql(
        TableName.IdentityUaClientSecret,
        "clientSecretTTL",
        MAX_CLIENT_SECRET_TTL_SECONDS
      );
      const query = db(TableName.IdentityUaClientSecret)
        .join(
          TableName.IdentityUniversalAuth,
          `${TableName.IdentityUaClientSecret}.identityUAId`,
          `${TableName.IdentityUniversalAuth}.id`
        )
        .where(`${TableName.IdentityUaClientSecret}.isClientSecretRevoked`, false)
        .where(`${TableName.IdentityUaClientSecret}.clientSecretTTL`, ">", 0);
      whereExpiresInWindow(query, expiresAt, scan);
      scopeToVisibleIdentities(query, `${TableName.IdentityUniversalAuth}.identityId`, scan);

      return (await query.select(
        db.ref("id").withSchema(TableName.IdentityUaClientSecret),
        db.ref("description").withSchema(TableName.IdentityUaClientSecret),
        db.ref("clientSecretPrefix").withSchema(TableName.IdentityUaClientSecret),
        db.ref("identityId").withSchema(TableName.IdentityUniversalAuth),
        db.ref("name").withSchema(TableName.Identity).as("identityName"),
        db.raw(`${expiresAt} as "expiresAt"`)
      )) as TExpiringClientSecret[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindExpiringUaClientSecrets" });
    }
  }

  async findExpiringTokenAuthTokens(scan: TExpiringCredentialScan): Promise<TExpiringTokenAuthToken[]> {
    try {
      const db = this.connection.reader();
      const expiresAt = expiresAtSql(
        TableName.IdentityAccessToken,
        "accessTokenTTL",
        MAX_IDENTITY_ACCESS_TOKEN_TTL_SECONDS
      );
      const query = db(TableName.IdentityAccessToken)
        .where(`${TableName.IdentityAccessToken}.authMethod`, IdentityAuthMethod.TOKEN_AUTH)
        .where(`${TableName.IdentityAccessToken}.isAccessTokenRevoked`, false)
        // POST /auth/token/revoke writes only the marker and leaves isAccessTokenRevoked false.
        .whereNotExists(
          (sub) =>
            void sub
              .select(db.raw("1"))
              .from(TableName.IdentityAccessTokenRevocation)
              .whereRaw("?? = ??::uuid", [
                `${TableName.IdentityAccessTokenRevocation}.id`,
                `${TableName.IdentityAccessToken}.id`
              ])
        )
        .where(`${TableName.IdentityAccessToken}.accessTokenTTL`, ">", 0);
      whereExpiresInWindow(query, expiresAt, scan);
      scopeToVisibleIdentities(query, `${TableName.IdentityAccessToken}.identityId`, scan);

      return (await query.select(
        db.ref("id").withSchema(TableName.IdentityAccessToken),
        db.ref("name").withSchema(TableName.IdentityAccessToken),
        db.ref("identityId").withSchema(TableName.IdentityAccessToken),
        db.ref("name").withSchema(TableName.Identity).as("identityName"),
        db.raw(`${expiresAt} as "expiresAt"`)
      )) as TExpiringTokenAuthToken[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindExpiringTokenAuthTokens" });
    }
  }

  // Reads the primary: an auth method change is delivered right after the write that emitted it.
  async listIdentityNames({
    identityIds,
    orgId
  }: {
    identityIds: string[];
    orgId: string;
  }): Promise<{ id: string; name: string }[]> {
    if (identityIds.length === 0) return [];
    try {
      return (await this.connection
        .reader({ readFrom: ReadFrom.Primary })(TableName.Identity)
        .whereIn("id", identityIds)
        .where({ orgId })
        .select("id", "name")) as { id: string; name: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentitiesByIds" });
    }
  }
}
