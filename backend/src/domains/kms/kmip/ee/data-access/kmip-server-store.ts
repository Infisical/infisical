import { TableName, TKmipServers } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";

import { KmipServer } from "../models/kmip-server";
import { TKmipServerCertificateConfigChanges, TKmipServerStore } from "../services/dependencies";

const isUniqueViolation = (error: unknown) =>
  (error as { code?: string } | undefined)?.code === DatabaseErrorCode.UniqueViolation;

const toModel = (row: TKmipServers | undefined): KmipServer | null => (row ? KmipServer.restore(row) : null);

export class KmipServerStore implements TKmipServerStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<KmipServer | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.KmipServer).where({ id }).first()) as
        | TKmipServers
        | undefined;
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindKmipServerById" });
    }
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }, options?: TReadOptions): Promise<KmipServer | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.KmipServer).where({ id, orgId }).first()) as
        | TKmipServers
        | undefined;
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindKmipServerInOrg" });
    }
  }

  async listByOrg(orgId: string, options?: TReadOptions): Promise<KmipServer[]> {
    try {
      const rows = (await this.connection.reader(options)(TableName.KmipServer).where({ orgId })) as TKmipServers[];
      return rows.map((row) => KmipServer.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListKmipServersByOrg" });
    }
  }

  async insert(kmipServer: KmipServer): Promise<void> {
    try {
      await this.connection.writer()(TableName.KmipServer).insert(kmipServer.toJSON());
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new RuleViolationError({
          message: `A KMIP server named "${kmipServer.name}" already exists`,
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "InsertKmipServer" });
    }
  }

  async updateCertificateConfig(
    id: string,
    { hostnamesOrIps, ttl, keyAlgorithm }: TKmipServerCertificateConfigChanges
  ): Promise<KmipServer | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.KmipServer)
        .where({ id })
        .update({ hostnamesOrIps, ttl, keyAlgorithm })
        .returning("*")) as TKmipServers[];
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateKmipServerCertificateConfig" });
    }
  }

  async bumpTokenVersion(id: string): Promise<KmipServer | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.KmipServer)
        .where({ id })
        .increment("tokenVersion", 1)
        .returning("*")) as TKmipServers[];
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "BumpKmipServerTokenVersion" });
    }
  }

  async delete(id: string): Promise<KmipServer | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.KmipServer)
        .where({ id })
        .delete()
        .returning("*")) as TKmipServers[];
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteKmipServer" });
    }
  }
}
