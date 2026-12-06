import { RecoveryCodeSet, TRecoveryCodeSetRecord } from "../models/recovery-code-set";
import { TRecoveryCodeStore } from "../services/dependencies";

export class InMemoryRecoveryCodeStore implements TRecoveryCodeStore {
  private rows = new Map<string, TRecoveryCodeSetRecord>();

  async findByUser(userId: string): Promise<RecoveryCodeSet | null> {
    const row = this.rows.get(userId);
    return row ? RecoveryCodeSet.restore(row) : null;
  }

  // The runner serializes by key lock, not by row, so this just reads.
  async findByUserForUpdate(userId: string): Promise<RecoveryCodeSet | null> {
    return this.findByUser(userId);
  }

  async replace(set: RecoveryCodeSet): Promise<void> {
    const record = set.toJSON();
    const existing = this.rows.get(record.userId);
    this.rows.set(record.userId, { ...record, id: existing?.id ?? record.id });
  }

  async save(set: RecoveryCodeSet): Promise<void> {
    const { id, userId, encryptedRecoveryCodes } = set.toJSON();
    const row = this.rows.get(userId);
    if (row?.id === id) this.rows.set(userId, { ...row, encryptedRecoveryCodes });
  }

  async deleteByUser(userId: string): Promise<void> {
    this.rows.delete(userId);
  }

  snapshot(): unknown {
    return new Map(this.rows);
  }

  restore(snapshot: unknown): void {
    this.rows = new Map(snapshot as Map<string, TRecoveryCodeSetRecord>);
  }
}
