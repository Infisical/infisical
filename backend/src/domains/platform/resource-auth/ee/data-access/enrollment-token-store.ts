import { TableName, TResourceTokenAuths } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { EnrollmentToken } from "../models/enrollment-token";
import { TEnrollmentTokenStore } from "../services/dependencies";

const toRecord = (row: TResourceTokenAuths) => ({
  id: row.id,
  orgId: row.orgId,
  bindingId: row.authMethodId,
  tokenHash: row.tokenHash,
  ttl: row.ttl,
  expiresAt: row.expiresAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt
});

export class EnrollmentTokenStore implements TEnrollmentTokenStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByHash(tokenHash: string, options?: TReadOptions): Promise<EnrollmentToken | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.ResourceTokenAuth).where({ tokenHash }).first()) as
        | TResourceTokenAuths
        | undefined;
      return row ? EnrollmentToken.restore(toRecord(row)) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindEnrollmentTokenByHash" });
    }
  }

  async hasPending(bindingId: string, options?: TReadOptions): Promise<boolean> {
    if (!isUuidV4(bindingId)) return false;
    try {
      const row = await this.connection
        .reader(options)(TableName.ResourceTokenAuth)
        .where({ authMethodId: bindingId })
        .first("id");
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "HasPendingEnrollmentToken" });
    }
  }

  async insert(token: EnrollmentToken): Promise<void> {
    const { bindingId, ...rest } = token.toJSON();
    try {
      await this.connection
        .writer()(TableName.ResourceTokenAuth)
        .insert({ ...rest, authMethodId: bindingId });
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertEnrollmentToken" });
    }
  }

  async deleteById(id: string): Promise<boolean> {
    if (!isUuidV4(id)) return false;
    try {
      const deleted = await this.connection.writer()(TableName.ResourceTokenAuth).where({ id }).delete();
      return deleted > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteEnrollmentToken" });
    }
  }

  async deleteForBinding(bindingId: string): Promise<number> {
    if (!isUuidV4(bindingId)) return 0;
    try {
      return await this.connection.writer()(TableName.ResourceTokenAuth).where({ authMethodId: bindingId }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteEnrollmentTokensForBinding" });
    }
  }
}
