import {
  TableName,
  TAppConnectionCredentialRotationsInsert,
  TAppConnectionCredentialRotationsUpdate
} from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";

import {
  TCredentialRotationRecord,
  TCredentialRotationStore,
  TCredentialRotationWithConnection
} from "../services/dependencies";

export class CredentialRotationStore implements TCredentialRotationStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByConnectionId(connectionId: string, options?: TReadOptions): Promise<TCredentialRotationRecord | null> {
    try {
      const rotation = await this.connection
        .reader(options)(TableName.AppConnectionCredentialRotation)
        .where(`${TableName.AppConnectionCredentialRotation}.connectionId`, connectionId)
        .first();
      return rotation ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "CredentialRotation: findByConnectionId" });
    }
  }

  async findByIdWithConnection(id: string, options?: TReadOptions): Promise<TCredentialRotationWithConnection | null> {
    try {
      const knex = this.connection.reader(options);
      const rotation = await knex(TableName.AppConnectionCredentialRotation)
        .where(`${TableName.AppConnectionCredentialRotation}.id`, id)
        .join(
          TableName.AppConnection,
          `${TableName.AppConnectionCredentialRotation}.connectionId`,
          `${TableName.AppConnection}.id`
        )
        .select(
          selectAllTableCols(TableName.AppConnectionCredentialRotation),
          knex.ref("orgId").withSchema(TableName.AppConnection),
          knex.ref("name").withSchema(TableName.AppConnection).as("connectionName"),
          knex.ref("app").withSchema(TableName.AppConnection).as("connectionApp"),
          knex.ref("method").withSchema(TableName.AppConnection).as("connectionMethod"),
          knex.ref("encryptedCredentials").withSchema(TableName.AppConnection).as("connectionEncryptedCredentials"),
          knex.ref("isAutoRotationEnabled").withSchema(TableName.AppConnection)
        )
        .first();
      return (rotation as TCredentialRotationWithConnection | undefined) ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "CredentialRotation: findByIdWithConnection" });
    }
  }

  async listDue(rotateBy: Date, options?: TReadOptions): Promise<(TCredentialRotationRecord & { orgId: string })[]> {
    try {
      const knex = this.connection.reader(options);
      const rotations = await knex(TableName.AppConnectionCredentialRotation)
        .join(
          TableName.AppConnection,
          `${TableName.AppConnectionCredentialRotation}.connectionId`,
          `${TableName.AppConnection}.id`
        )
        .where(`${TableName.AppConnection}.isAutoRotationEnabled`, true)
        .where(`${TableName.AppConnectionCredentialRotation}.nextRotationAt`, "<=", rotateBy)
        .select(selectAllTableCols(TableName.AppConnectionCredentialRotation))
        .select(knex.ref("orgId").withSchema(TableName.AppConnection));
      return rotations as (TCredentialRotationRecord & { orgId: string })[];
    } catch (error) {
      throw new DatabaseError({ error, name: "CredentialRotation: listDue" });
    }
  }

  async insert(rotation: TAppConnectionCredentialRotationsInsert): Promise<TCredentialRotationRecord> {
    try {
      const [row] = await this.connection
        .writer()(TableName.AppConnectionCredentialRotation)
        .insert(rotation)
        .returning("*");
      return row;
    } catch (error) {
      throw new DatabaseError({ error, name: "CredentialRotation: insert" });
    }
  }

  async update(id: string, changes: TAppConnectionCredentialRotationsUpdate): Promise<void> {
    try {
      await this.connection.writer()(TableName.AppConnectionCredentialRotation).where({ id }).update(changes);
    } catch (error) {
      throw new DatabaseError({ error, name: "CredentialRotation: update" });
    }
  }
}
