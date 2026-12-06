import { IdentityAuthMethod, TableName, TIdentityAccessTokens } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { AccessToken } from "../models/access-token";
import { TAccessTokenStore, TAccessTokenWithIdentity } from "../services/dependencies";

type TAccessTokenRow = TIdentityAccessTokens & { identityOrgId: string; identityName: string };

const toAccessToken = (row: TIdentityAccessTokens) =>
  AccessToken.restore({
    id: row.id,
    identityId: row.identityId,
    authMethod: row.authMethod,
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
}
