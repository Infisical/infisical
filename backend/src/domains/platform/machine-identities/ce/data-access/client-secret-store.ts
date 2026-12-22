import { TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { ClientSecret, MAX_CLIENT_SECRET_TTL_SECONDS, TClientSecretRecord } from "../models/client-secret";
import { TClientSecretStore } from "../services/dependencies";

const toClientSecret = (row: TClientSecretRecord) =>
  ClientSecret.restore({
    ...row,
    clientSecretNumUses: Number(row.clientSecretNumUses),
    clientSecretNumUsesLimit: Number(row.clientSecretNumUsesLimit),
    clientSecretTTL: Number(row.clientSecretTTL)
  });

export class ClientSecretStore implements TClientSecretStore {
  constructor(private readonly connection: TStoreConnection) {}

  async insert(clientSecret: ClientSecret): Promise<ClientSecret> {
    const { createdAt, updatedAt, ...record } = clientSecret.toJSON();
    try {
      const [row] = (await this.connection
        .writer()(TableName.IdentityUaClientSecret)
        .insert(record)
        .returning("*")) as TClientSecretRecord[];
      return toClientSecret(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertIdentityUaClientSecret" });
    }
  }

  async findById(
    { id, universalAuthId }: { id: string; universalAuthId: string },
    options?: TReadOptions
  ): Promise<ClientSecret | null> {
    if (!isUuidV4(id)) return null;
    try {
      const row = (await this.connection
        .reader(options)(TableName.IdentityUaClientSecret)
        .where({ id, identityUAId: universalAuthId })
        .first()) as TClientSecretRecord | undefined;
      return row ? toClientSecret(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityUaClientSecret" });
    }
  }

  async listActive(
    { universalAuthId, prefix }: { universalAuthId: string; prefix?: string },
    options?: TReadOptions
  ): Promise<ClientSecret[]> {
    try {
      const query = this.connection
        .reader(options)(TableName.IdentityUaClientSecret)
        .where({ identityUAId: universalAuthId, isClientSecretRevoked: false });
      if (prefix !== undefined) void query.where({ clientSecretPrefix: prefix });
      const rows = (await query) as TClientSecretRecord[];
      return rows.map(toClientSecret);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListIdentityUaClientSecrets" });
    }
  }

  async countLive({ universalAuthId }: { universalAuthId: string }, options?: TReadOptions): Promise<number> {
    try {
      const db = this.connection.reader(options);
      const T = TableName.IdentityUaClientSecret;
      const row = (await db(T)
        .where({ identityUAId: universalAuthId, isClientSecretRevoked: false })
        .whereNot((qb) => {
          void qb
            .where("clientSecretNumUsesLimit", ">", 0)
            .andWhere("clientSecretNumUses", ">=", db.ref("clientSecretNumUsesLimit").withSchema(T));
        })
        .whereNot((qb) => {
          void qb
            .where("clientSecretTTL", ">", 0)
            .andWhereRaw(`"${T}"."createdAt" + make_interval(secs => LEAST("${T}"."clientSecretTTL", ?)) < NOW()`, [
              MAX_CLIENT_SECRET_TTL_SECONDS
            ]);
        })
        .count("id as count")
        .first()) as { count?: string | number } | undefined;
      return Number(row?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountLiveIdentityUaClientSecrets" });
    }
  }

  async update(clientSecret: ClientSecret): Promise<ClientSecret | null> {
    const { id, isClientSecretRevoked } = clientSecret.toJSON();
    try {
      const [row] = (await this.connection
        .writer()(TableName.IdentityUaClientSecret)
        .where({ id })
        .update({ isClientSecretRevoked })
        .returning("*")) as TClientSecretRecord[];
      return row ? toClientSecret(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateIdentityUaClientSecret" });
    }
  }

  async recordUse(clientSecretId: string): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.IdentityUaClientSecret)
        .where({ id: clientSecretId })
        .update({ clientSecretLastUsedAt: new Date() })
        .increment("clientSecretNumUses", 1);
    } catch (error) {
      throw new DatabaseError({ error, name: "IncrementUsage" });
    }
  }

  async deleteExpiredBatch(limit: number): Promise<number> {
    const db = this.connection.writer();
    try {
      const expiredIds = db(TableName.IdentityUaClientSecret)
        .where((expired) => {
          void expired
            .where({ isClientSecretRevoked: true })
            .orWhere((qb) => {
              void qb
                .where("clientSecretNumUsesLimit", ">", 0)
                .andWhere(
                  "clientSecretNumUses",
                  ">=",
                  db.ref("clientSecretNumUsesLimit").withSchema(TableName.IdentityUaClientSecret)
                );
            })
            .orWhere((qb) => {
              void qb
                .where("clientSecretTTL", ">", 0)
                .andWhereRaw(
                  `"${TableName.IdentityUaClientSecret}"."createdAt" + make_interval(secs => LEAST("${TableName.IdentityUaClientSecret}"."clientSecretTTL", ?)) < NOW()`,
                  [MAX_CLIENT_SECRET_TTL_SECONDS]
                );
            });
        })
        .select("id")
        .limit(limit);
      return await db(TableName.IdentityUaClientSecret).whereIn("id", expiredIds).del();
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteExpiredIdentityUaClientSecrets" });
    }
  }
}
