import { IdentityAuthMethod, TableName, TIdentityAccessTokens } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { AccessToken, MAX_IDENTITY_ACCESS_TOKEN_TTL_SECONDS } from "../models/access-token";
import { TAccessTokenStore, TAccessTokenWithIdentity } from "../services/dependencies";

const PRUNE_STATEMENT_TIMEOUT_MS = 10 * 60 * 1000;

type TAccessTokenRow = TIdentityAccessTokens & { identityOrgId: string; identityName: string };

const toAccessToken = (row: TIdentityAccessTokens) =>
  AccessToken.restore({
    id: row.id,
    identityId: row.identityId,
    authMethod: row.authMethod as IdentityAuthMethod,
    subOrganizationId: row.subOrganizationId ?? null,
    name: row.name ?? null,
    accessTokenTTL: row.accessTokenTTL,
    accessTokenMaxTTL: row.accessTokenMaxTTL,
    accessTokenNumUses: row.accessTokenNumUses,
    accessTokenNumUsesLimit: row.accessTokenNumUsesLimit,
    accessTokenPeriod: row.accessTokenPeriod,
    accessTokenLastUsedAt: row.accessTokenLastUsedAt ?? null,
    accessTokenLastRenewedAt: row.accessTokenLastRenewedAt ?? null,
    isAccessTokenRevoked: row.isAccessTokenRevoked,
    identityUAClientSecretId: row.identityUAClientSecretId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });

export class AccessTokenStore implements TAccessTokenStore {
  constructor(private readonly connection: TStoreConnection) {}

  async insert(token: AccessToken): Promise<void> {
    try {
      await this.connection.writer()(TableName.IdentityAccessToken).insert(token.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertIdentityAccessToken" });
    }
  }

  async findById(tokenId: string, options?: TReadOptions): Promise<TAccessTokenWithIdentity | null> {
    const db = this.connection.reader(options);
    try {
      const row = (await db(TableName.IdentityAccessToken)
        .join(TableName.Identity, `${TableName.Identity}.id`, `${TableName.IdentityAccessToken}.identityId`)
        .where(`${TableName.IdentityAccessToken}.id`, tokenId)
        .select(`${TableName.IdentityAccessToken}.*`)
        .select(db.ref("orgId").withSchema(TableName.Identity).as("identityOrgId"))
        .select(db.ref("name").withSchema(TableName.Identity).as("identityName"))
        .first()) as TAccessTokenRow | undefined;
      if (!row) return null;
      return { token: toAccessToken(row), identityOrgId: row.identityOrgId, identityName: row.identityName };
    } catch (error) {
      throw new DatabaseError({ error, name: "IdAccessTokenFindOne" });
    }
  }

  async findForAuthMethod(
    { tokenId, authMethod, activeOnly }: { tokenId: string; authMethod: IdentityAuthMethod; activeOnly?: boolean },
    options?: TReadOptions
  ): Promise<AccessToken | null> {
    if (!isUuidV4(tokenId)) return null;
    try {
      const query = this.connection.reader(options)(TableName.IdentityAccessToken).where({ id: tokenId, authMethod });
      if (activeOnly) void query.where({ isAccessTokenRevoked: false });
      const row = (await query.first()) as TIdentityAccessTokens | undefined;
      return row ? toAccessToken(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityAccessTokenForAuthMethod" });
    }
  }

  async listForAuthMethod(
    {
      identityId,
      authMethod,
      offset,
      limit
    }: { identityId: string; authMethod: IdentityAuthMethod; offset: number; limit: number },
    options?: TReadOptions
  ): Promise<AccessToken[]> {
    if (!isUuidV4(identityId)) return [];
    try {
      const rows = (await this.connection
        .reader(options)(TableName.IdentityAccessToken)
        .where({ identityId, authMethod })
        .orderBy("updatedAt", "desc")
        .offset(offset)
        .limit(limit)) as TIdentityAccessTokens[];
      return rows.map(toAccessToken);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListIdentityAccessTokensForAuthMethod" });
    }
  }

  // Writes only the columns the token's methods set, so a rename cannot undo a revoke that landed after its read.
  async update(token: AccessToken): Promise<AccessToken | null> {
    const changes = token.changes();
    try {
      const query = this.connection.writer()(TableName.IdentityAccessToken).where({ id: token.id });
      const [row] = (
        Object.keys(changes).length ? await query.update(changes).returning("*") : [await query.first()]
      ) as (TIdentityAccessTokens | undefined)[];
      return row ? toAccessToken(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateIdentityAccessToken" });
    }
  }

  async deleteForAuthMethod({
    identityId,
    authMethod
  }: {
    identityId: string;
    authMethod: IdentityAuthMethod;
  }): Promise<number> {
    if (!isUuidV4(identityId)) return 0;
    try {
      return await this.connection.writer()(TableName.IdentityAccessToken).where({ identityId, authMethod }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteIdentityAccessTokensForAuthMethod" });
    }
  }

  async deleteExpiredBatch({ now, limit }: { now: Date; limit: number }): Promise<number> {
    const db = this.connection.writer();
    try {
      await db.raw(`SET LOCAL statement_timeout = ${PRUNE_STATEMENT_TIMEOUT_MS}`);
      // The default random_page_cost of 4.0 steers the planner off the indexes below; SSD-backed random reads are cheap.
      await db.raw(`SET LOCAL random_page_cost = 1.1`);

      const revokedTokens = db(TableName.IdentityAccessToken).where({ isAccessTokenRevoked: true }).select("id");
      const exceededUsageLimit = db(TableName.IdentityAccessToken)
        .where("accessTokenNumUsesLimit", ">", 0)
        .andWhere(
          "accessTokenNumUses",
          ">=",
          db.ref("accessTokenNumUsesLimit").withSchema(TableName.IdentityAccessToken)
        )
        .select("id");
      // The COALESCE ... AT TIME ZONE 'UTC' expression matches the expression index, so keep it as written.
      const expiredTtl = db(TableName.IdentityAccessToken)
        .where("accessTokenTTL", ">", 0)
        .andWhereRaw(
          `(COALESCE("${TableName.IdentityAccessToken}"."accessTokenLastRenewedAt", "${TableName.IdentityAccessToken}"."createdAt") AT TIME ZONE 'UTC')
            + make_interval(secs => LEAST("${TableName.IdentityAccessToken}"."accessTokenTTL", ?))
            < ?::timestamptz AT TIME ZONE 'UTC'`,
          [MAX_IDENTITY_ACCESS_TOKEN_TTL_SECONDS, now]
        )
        .select("id");

      // One arm per index; union them rather than OR the conditions, or the planner stops using the indexes.
      const expiredIds = db
        .select("id")
        .from(revokedTokens.unionAll(exceededUsageLimit).unionAll(expiredTtl).as("all_expired_tokens"))
        .limit(limit);
      return await db(TableName.IdentityAccessToken).whereIn("id", expiredIds).del();
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteExpiredIdentityAccessTokens" });
    }
  }
}
