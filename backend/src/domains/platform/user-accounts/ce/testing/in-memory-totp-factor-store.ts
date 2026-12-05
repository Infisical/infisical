import { randomUUID } from "node:crypto";

import { TotpFactor, TTotpFactorRecord } from "../models/totp-factor";
import { TNewTotpFactor, TTotpFactorStore } from "../services/dependencies";

export class InMemoryTotpFactorStore implements TTotpFactorStore {
  private rows = new Map<string, TTotpFactorRecord>();

  async findByUser(userId: string): Promise<TotpFactor | null> {
    const row = [...this.rows.values()].find((candidate) => candidate.userId === userId);
    return row ? TotpFactor.restore(row) : null;
  }

  async hasVerifiedFactor(userId: string): Promise<boolean> {
    return [...this.rows.values()].some((row) => row.userId === userId && row.isVerified);
  }

  async insert({ userId, encryptedSecret }: TNewTotpFactor): Promise<TotpFactor> {
    if ([...this.rows.values()].some((candidate) => candidate.userId === userId)) {
      throw new Error("duplicate key value violates unique constraint on userId");
    }
    const row = { id: randomUUID(), userId, encryptedSecret, isVerified: false };
    this.rows.set(row.id, row);
    return TotpFactor.restore(row);
  }

  async saveVerified(factor: TotpFactor): Promise<TotpFactor> {
    const { id, isVerified } = factor.toJSON();
    const row = { ...(this.rows.get(id) as TTotpFactorRecord), isVerified };
    this.rows.set(id, row);
    return TotpFactor.restore(row);
  }

  async delete(factor: TotpFactor): Promise<void> {
    this.rows.delete(factor.id);
  }

  snapshot(): unknown {
    return new Map(this.rows);
  }

  restore(snapshot: unknown): void {
    this.rows = new Map(snapshot as Map<string, TTotpFactorRecord>);
  }
}
