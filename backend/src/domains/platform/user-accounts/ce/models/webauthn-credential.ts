import { PermissionDeniedError } from "@app/domains/lib/errors";

export type TWebAuthnCredentialRecord = {
  id: string;
  userId: string;
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string[] | null;
  name: string | null;
  lastUsedAt: Date | null;
  createdAt: Date;
};

// A passkey the user registered.
export class WebAuthnCredential {
  private constructor(private record: TWebAuthnCredentialRecord) {}

  static restore(record: TWebAuthnCredentialRecord): WebAuthnCredential {
    return new WebAuthnCredential({ ...record });
  }

  get id(): string {
    return this.record.id;
  }

  get userId(): string {
    return this.record.userId;
  }

  get credentialId(): string {
    return this.record.credentialId;
  }

  get publicKey(): string {
    return this.record.publicKey;
  }

  get counter(): number {
    return this.record.counter;
  }

  get transports(): string[] | null {
    return this.record.transports;
  }

  get name(): string | null {
    return this.record.name;
  }

  get createdAt(): Date {
    return this.record.createdAt;
  }

  get lastUsedAt(): Date | null {
    return this.record.lastUsedAt;
  }

  assertOwnedBy(userId: string): void {
    if (this.record.userId !== userId) {
      throw new PermissionDeniedError({ message: "Credential does not belong to this user" });
    }
  }

  // An empty name keeps the current one.
  rename(name?: string): void {
    this.record = { ...this.record, name: name || this.record.name };
  }

  recordUse({ counter, at }: { counter: number; at: Date }): void {
    this.record = { ...this.record, counter, lastUsedAt: at };
  }

  toJSON(): TWebAuthnCredentialRecord {
    return { ...this.record };
  }
}
