import { randomUUID } from "node:crypto";

import { TWebAuthnCredentialRecord, WebAuthnCredential } from "../models/webauthn-credential";
import { TNewWebAuthnCredential, TWebAuthnCredentialStore } from "../services/dependencies";

export class InMemoryWebAuthnCredentialStore implements TWebAuthnCredentialStore {
  private rows = new Map<string, TWebAuthnCredentialRecord>();

  async findById(id: string): Promise<WebAuthnCredential | null> {
    const row = this.rows.get(id);
    return row ? WebAuthnCredential.restore(row) : null;
  }

  async findByCredentialId(credentialId: string): Promise<WebAuthnCredential | null> {
    const row = [...this.rows.values()].find((candidate) => candidate.credentialId === credentialId);
    return row ? WebAuthnCredential.restore(row) : null;
  }

  async listByUser(userId: string): Promise<WebAuthnCredential[]> {
    return [...this.rows.values()]
      .filter((row) => row.userId === userId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((row) => WebAuthnCredential.restore(row));
  }

  async insert(credential: TNewWebAuthnCredential): Promise<WebAuthnCredential> {
    if ([...this.rows.values()].some((row) => row.credentialId === credential.credentialId)) {
      throw new Error("duplicate key value violates unique constraint on credentialId");
    }
    const row = { ...credential, id: randomUUID(), lastUsedAt: null, createdAt: new Date() };
    this.rows.set(row.id, row);
    return WebAuthnCredential.restore(row);
  }

  async saveName(credential: WebAuthnCredential): Promise<WebAuthnCredential | null> {
    const { id, name } = credential.toJSON();
    return this.update(id, { name });
  }

  async saveUse(credential: WebAuthnCredential): Promise<WebAuthnCredential | null> {
    const { id, counter, lastUsedAt } = credential.toJSON();
    return this.update(id, { counter, lastUsedAt });
  }

  private update(
    id: string,
    patch: Partial<Pick<TWebAuthnCredentialRecord, "name" | "counter" | "lastUsedAt">>
  ): WebAuthnCredential | null {
    const current = this.rows.get(id);
    if (!current) return null;
    const row = { ...current, ...patch };
    this.rows.set(id, row);
    return WebAuthnCredential.restore(row);
  }

  async delete(credential: WebAuthnCredential): Promise<void> {
    this.rows.delete(credential.id);
  }

  snapshot(): unknown {
    return new Map(this.rows);
  }

  restore(snapshot: unknown): void {
    this.rows = new Map(snapshot as Map<string, TWebAuthnCredentialRecord>);
  }
}
