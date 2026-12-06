import { TableName, TIdentities } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { Identity } from "../models/identity";
import { TIdentityStore } from "../services/dependencies";

const toRecord = (row: TIdentities) => ({
  id: row.id,
  name: row.name,
  orgId: row.orgId,
  projectId: row.projectId ?? null,
  hasDeleteProtection: row.hasDeleteProtection,
  authMethod: row.authMethod ?? null,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt
});

export class IdentityStore implements TIdentityStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(identityId: string, options?: TReadOptions): Promise<Identity | null> {
    if (!isUuidV4(identityId)) return null;
    try {
      const row = (await this.connection.reader(options)(TableName.Identity).where({ id: identityId }).first()) as
        | TIdentities
        | undefined;
      return row ? Identity.restore(toRecord(row)) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityById" });
    }
  }

  async insert(identity: Identity): Promise<void> {
    try {
      await this.connection.writer()(TableName.Identity).insert(identity.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertIdentity" });
    }
  }

  async update(identity: Identity): Promise<void> {
    const { id, name, hasDeleteProtection } = identity.toJSON();
    try {
      await this.connection.writer()(TableName.Identity).where({ id }).update({ name, hasDeleteProtection });
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateIdentity" });
    }
  }

  async deleteById(identityId: string): Promise<boolean> {
    if (!isUuidV4(identityId)) return false;
    try {
      const deleted = await this.connection.writer()(TableName.Identity).where({ id: identityId }).delete();
      return deleted > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteIdentity" });
    }
  }
}
