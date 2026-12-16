import { TableName, TOauthClients } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { OauthGrantType } from "@app/lib/auth/oauth";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { OauthClient } from "../models/oauth-client";
import { TOauthClientStore } from "../services/dependencies";

const toClient = (row: TOauthClients) =>
  OauthClient.restore({
    ...row,
    description: row.description ?? null,
    grantTypes: row.grantTypes as OauthGrantType[],
    tokenExchangeAudience: row.tokenExchangeAudience ?? null
  });

export class OauthClientStore implements TOauthClientStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByClientId(clientId: string, options?: TReadOptions): Promise<OauthClient | null> {
    try {
      const row = await this.connection.reader(options)(TableName.OauthClient).where({ clientId }).first();
      return row ? toClient(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOauthClientByClientId" });
    }
  }

  async findByIdInOrg(id: string, orgId: string, options?: TReadOptions): Promise<OauthClient | null> {
    if (!isUuidV4(id)) return null;
    try {
      const row = await this.connection.reader(options)(TableName.OauthClient).where({ id, orgId }).first();
      return row ? toClient(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOauthClientByIdInOrg" });
    }
  }

  async listByOrgId(orgId: string, options?: TReadOptions): Promise<OauthClient[]> {
    try {
      const rows = await this.connection.reader(options)(TableName.OauthClient).where({ orgId });
      return rows.map(toClient);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListOauthClients" });
    }
  }

  async countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number> {
    try {
      const reader = this.connection.reader(options);
      const result = await reader(TableName.OauthClient)
        .whereIn(
          "orgId",
          reader(TableName.Organization).where("id", rootOrgId).orWhere("rootOrgId", rootOrgId).select("id")
        )
        .count({ count: "id" })
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountOauthClientsInOrgTree" });
    }
  }

  async insert(client: OauthClient): Promise<OauthClient> {
    try {
      const [row] = await this.connection.writer()(TableName.OauthClient).insert(client.toJSON()).returning("*");
      return toClient(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "CreateOauthClient" });
    }
  }

  async saveConfiguration(client: OauthClient): Promise<OauthClient | null> {
    const {
      name,
      description,
      grantTypes,
      redirectUris,
      requirePkce,
      accessTokenTTL,
      tokenExchangeAudience,
      tokenExchangeIdpSatisfiesMfa
    } = client.toJSON();
    try {
      const [row] = await this.connection
        .writer()(TableName.OauthClient)
        .where({ id: client.id })
        .update({
          name,
          description,
          grantTypes,
          redirectUris,
          requirePkce,
          accessTokenTTL,
          tokenExchangeAudience,
          tokenExchangeIdpSatisfiesMfa
        })
        .returning("*");
      return row ? toClient(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateOauthClientConfiguration" });
    }
  }

  async saveSecret(client: OauthClient): Promise<OauthClient | null> {
    const { clientSecretHash, clientSecretPrefix } = client.toJSON();
    try {
      const [row] = await this.connection
        .writer()(TableName.OauthClient)
        .where({ id: client.id })
        .update({ clientSecretHash, clientSecretPrefix })
        .returning("*");
      return row ? toClient(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateOauthClientSecret" });
    }
  }

  async delete(id: string): Promise<OauthClient | null> {
    if (!isUuidV4(id)) return null;
    try {
      const [row] = await this.connection.writer()(TableName.OauthClient).where({ id }).delete().returning("*");
      return row ? toClient(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteOauthClient" });
    }
  }

  async findForUpdate(id: string): Promise<OauthClient | null> {
    if (!isUuidV4(id)) return null;
    try {
      const row = await this.connection.writer()(TableName.OauthClient).where({ id }).forUpdate().first();
      return row ? toClient(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOauthClientForUpdate" });
    }
  }
}
