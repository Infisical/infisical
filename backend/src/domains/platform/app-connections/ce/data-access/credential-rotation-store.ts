import { TableName, TAppConnectionCredentialRotations } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";

import {
  AppConnectionCredentialRotationStatus,
  AppConnectionCredentialRotationStrategy
} from "../models/credential-rotation/app-connection-credential-rotation-enums";
import {
  CredentialRotation,
  TCredentialRotationChanges,
  TCredentialRotationRecord
} from "../models/credential-rotation/credential-rotation";
import { TRotateAtUtc } from "../models/credential-rotation/rotation-schedule";
import { TCredentialRotationStore, TRotationConnectionSummary } from "../services/dependencies";

const toModel = (row: TAppConnectionCredentialRotations) =>
  CredentialRotation.restore({
    ...row,
    strategy: row.strategy as AppConnectionCredentialRotationStrategy,
    rotateAtUtc: row.rotateAtUtc as TRotateAtUtc,
    rotationStatus: row.rotationStatus as AppConnectionCredentialRotationStatus,
    lastRotationAttemptedAt: row.lastRotationAttemptedAt ?? null,
    lastRotatedAt: row.lastRotatedAt ?? null,
    encryptedLastRotationMessage: row.encryptedLastRotationMessage ?? null,
    lastRotationJobId: row.lastRotationJobId ?? null,
    nextRotationAt: row.nextRotationAt ?? null
  });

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
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "CredentialRotation: findByConnectionId" });
    }
  }

  async findByIdWithConnection(
    id: string,
    options?: TReadOptions
  ): Promise<{ rotation: CredentialRotation; connection: TRotationConnectionSummary } | null> {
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
          knex.ref("orgId").withSchema(TableName.AppConnection),
          knex.ref("name").withSchema(TableName.AppConnection).as("connectionName"),
          knex.ref("isAutoRotationEnabled").withSchema(TableName.AppConnection)
        )
        .first()) as
        | (TAppConnectionCredentialRotations & {
            orgId: string;
            connectionName: string;
            isAutoRotationEnabled: boolean;
          })
        | undefined;
      if (!row) return null;

      const { orgId, connectionName, isAutoRotationEnabled, ...rotation } = row;
      return { rotation: toModel(rotation), connection: { orgId, name: connectionName, isAutoRotationEnabled } };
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
      return (rows as TAppConnectionCredentialRotations[]).map(toModel);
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
      return toModel(row);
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
