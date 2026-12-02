import { SecretsActivation, TSecretsActivationRecord } from "../models/secrets-activation";
import { TSecretsActivationStore } from "../services/dependencies";

const key = ({ userId, orgId }: { userId: string; orgId: string }) => `${userId}:${orgId}`;

export class InMemorySecretsActivationStore implements TSecretsActivationStore {
  private rows = new Map<string, TSecretsActivationRecord>();

  // Seeds a row as a test needs it, like one stamped days ago.
  put(record: TSecretsActivationRecord): void {
    this.rows.set(key(record), { ...record });
  }

  get(input: { userId: string; orgId: string }): TSecretsActivationRecord | undefined {
    const row = this.rows.get(key(input));
    return row ? { ...row } : undefined;
  }

  async findForUpdate(input: { userId: string; orgId: string }): Promise<SecretsActivation | null> {
    const row = this.rows.get(key(input));
    return row ? SecretsActivation.restore(row) : null;
  }

  async upsert(activation: SecretsActivation): Promise<SecretsActivation> {
    const record = activation.toJSON();
    const existing = this.rows.get(key(record));
    const row = existing
      ? { ...existing, firstSecretCreatedAt: record.firstSecretCreatedAt, updatedAt: new Date() }
      : record;
    this.rows.set(key(record), row);
    return SecretsActivation.restore(row);
  }

  async save(activation: SecretsActivation): Promise<SecretsActivation> {
    if (!this.rows.has(key(activation.toJSON()))) throw new Error("Saving an activation that was never inserted");
    const record = { ...activation.toJSON(), updatedAt: new Date() };
    this.rows.set(key(record), record);
    return SecretsActivation.restore(record);
  }

  snapshot(): unknown {
    return new Map(this.rows);
  }

  restore(snapshot: unknown): void {
    this.rows = new Map(snapshot as Map<string, TSecretsActivationRecord>);
  }
}
