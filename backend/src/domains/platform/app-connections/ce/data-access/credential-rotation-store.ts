import { AppConnectionsSchema, TableName, TAppConnectionCredentialRotations, TAppConnections } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";

import { AppConnection } from "../models/app-connection";
import {
  CredentialRotation,
  TCredentialRotationChanges,
  TCredentialRotationRecord
} from "../models/credential-rotation/credential-rotation";
import { TCredentialRotationStore } from "../services/dependencies";
import { selectJoinedColumns, splitJoinedRow } from "./joined-columns";
import { connectionFromRow, rotationFromRow } from "./row-mappers";

const CONNECTION_PREFIX = "connection_";
const CONNECTION_COLUMNS = Object.keys(AppConnectionsSchema.shape);

// The schedule is a jsonb column, which takes a JSON string.
const toColumns = <T extends Partial<TCredentialRotationRecord>>({ rotateAtUtc, ...fields }: T) => ({
  ...fields,
  ...(rotateAtUtc ? { rotateAtUtc: JSON.stringify(rotateAtUtc) } : {})
});

export class CredentialRotationStore implements TCredentialRotationStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByConnectionId(connectionId: string, options?: TReadOptions): Promise<CredentialRotation | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.AppConnectionCredentialRotation)
        .where(`${TableName.AppConnectionCredentialRotation}.connectionId`, connectionId)
        .first();
      return row ? rotationFromRow(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "CredentialRotation: findByConnectionId" });
    }
  }

  async findByIdWithConnection(
    id: string,
    options?: TReadOptions
  ): Promise<{ rotation: CredentialRotation; connection: AppConnection } | null> {
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(TableName.AppConnectionCredentialRotation)
        .where(`${TableName.AppConnectionCredentialRotation}.id`, id)
        .join(
          TableName.AppConnection,
          `${TableName.AppConnectionCredentialRotation}.connectionId`,
          `${TableName.AppConnection}.id`
        )
        .select(
          selectAllTableCols(TableName.AppConnectionCredentialRotation),
          ...selectJoinedColumns(knex, TableName.AppConnection, CONNECTION_COLUMNS, CONNECTION_PREFIX)
        )
        .first()) as Record<string, unknown> | undefined;
      if (!row) return null;

      const { main, joined } = splitJoinedRow(row, CONNECTION_PREFIX);
      const rotation = rotationFromRow(main as TAppConnectionCredentialRotations);
      if (!joined || !rotation) return null;
      return { rotation, connection: connectionFromRow(joined as TAppConnections) };
    } catch (error) {
      throw new DatabaseError({ error, name: "CredentialRotation: findByIdWithConnection" });
    }
  }

  async listDue(rotateBy: Date, options?: TReadOptions): Promise<CredentialRotation[]> {
    try {
      const rows = await this.connection
        .reader(options)(TableName.AppConnectionCredentialRotation)
        .join(
          TableName.AppConnection,
          `${TableName.AppConnectionCredentialRotation}.connectionId`,
          `${TableName.AppConnection}.id`
        )
        .where(`${TableName.AppConnection}.isAutoRotationEnabled`, true)
        .where(`${TableName.AppConnectionCredentialRotation}.nextRotationAt`, "<=", rotateBy)
        .select(selectAllTableCols(TableName.AppConnectionCredentialRotation));
      return (rows as TAppConnectionCredentialRotations[])
        .map(rotationFromRow)
        .filter((rotation): rotation is CredentialRotation => rotation !== null);
    } catch (error) {
      throw new DatabaseError({ error, name: "CredentialRotation: listDue" });
    }
  }

  async insert(rotation: CredentialRotation): Promise<CredentialRotation> {
    try {
      // DB sets the timestamps so they follow its clock, not the pod's.
      const { createdAt, updatedAt, ...record } = rotation.toJSON();
      const [row] = await this.connection
        .writer()(TableName.AppConnectionCredentialRotation)
        .insert(toColumns(record))
        .returning("*");
      const inserted = rotationFromRow(row);
      if (!inserted) throw new Error("Inserted rotation has an invalid schedule");
      return inserted;
    } catch (error) {
      throw new DatabaseError({ error, name: "CredentialRotation: insert" });
    }
  }

  async save(rotation: CredentialRotation): Promise<void> {
    const changes: TCredentialRotationChanges = rotation.pendingChanges();
    if (Object.keys(changes).length === 0) return;
    try {
      await this.connection
        .writer()(TableName.AppConnectionCredentialRotation)
        .where({ id: rotation.id })
        .update(toColumns(changes));
    } catch (error) {
      throw new DatabaseError({ error, name: "CredentialRotation: save" });
    }
  }
}
