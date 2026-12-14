import { TableName, TUserMfaRecoveryCodes } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { RecoveryCodeSet } from "../models/recovery-code-set";
import { TRecoveryCodeStore } from "../services/dependencies";

const toModel = ({ id, userId, encryptedRecoveryCodes }: TUserMfaRecoveryCodes) =>
  RecoveryCodeSet.restore({ id, userId, encryptedRecoveryCodes });

export class RecoveryCodeStore implements TRecoveryCodeStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByUser(userId: string, options?: TReadOptions): Promise<RecoveryCodeSet | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.UserMfaRecoveryCode).where({ userId }).first()) as
        | TUserMfaRecoveryCodes
        | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find recovery codes by user" });
    }
  }

  async findByUserForUpdate(userId: string): Promise<RecoveryCodeSet | null> {
    try {
      const row = (await this.connection
        .writer()(TableName.UserMfaRecoveryCode)
        .where({ userId })
        .forUpdate()
        .first()) as TUserMfaRecoveryCodes | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find recovery codes by user for update" });
    }
  }

  async replace(set: RecoveryCodeSet): Promise<void> {
    const { userId, encryptedRecoveryCodes } = set.toJSON();
    try {
      await this.connection
        .writer()(TableName.UserMfaRecoveryCode)
        .insert({ userId, encryptedRecoveryCodes })
        .onConflict("userId")
        .merge({ encryptedRecoveryCodes });
    } catch (error) {
      throw new DatabaseError({ error, name: "Replace recovery codes" });
    }
  }

  async save(set: RecoveryCodeSet): Promise<void> {
    const { id, encryptedRecoveryCodes } = set.toJSON();
    try {
      await this.connection.writer()(TableName.UserMfaRecoveryCode).where({ id }).update({ encryptedRecoveryCodes });
    } catch (error) {
      throw new DatabaseError({ error, name: "Save recovery codes" });
    }
  }

  async deleteByUser(userId: string): Promise<void> {
    try {
      await this.connection.writer()(TableName.UserMfaRecoveryCode).where({ userId }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete recovery codes" });
    }
  }
}
