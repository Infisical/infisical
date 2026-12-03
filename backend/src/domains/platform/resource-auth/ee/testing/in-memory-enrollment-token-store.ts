import { EnrollmentToken, TEnrollmentTokenRecord } from "../models/enrollment-token";
import { TEnrollmentTokenStore } from "../services/dependencies";

export class InMemoryEnrollmentTokenStore implements TEnrollmentTokenStore {
  private rows: TEnrollmentTokenRecord[] = [];

  async findByHash(tokenHash: string): Promise<EnrollmentToken | null> {
    const row = this.rows.find((candidate) => candidate.tokenHash === tokenHash);
    return row ? EnrollmentToken.restore(row) : null;
  }

  async hasPending(bindingId: string): Promise<boolean> {
    return this.rows.some((row) => row.bindingId === bindingId);
  }

  async insert(token: EnrollmentToken): Promise<void> {
    this.rows.push(token.toJSON());
  }

  async deleteById(id: string): Promise<boolean> {
    const before = this.rows.length;
    this.rows = this.rows.filter((row) => row.id !== id);
    return this.rows.length < before;
  }

  async deleteForBinding(bindingId: string): Promise<number> {
    const before = this.rows.length;
    this.rows = this.rows.filter((row) => row.bindingId !== bindingId);
    return before - this.rows.length;
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TEnrollmentTokenRecord[]).map((row) => ({ ...row }));
  }
}
