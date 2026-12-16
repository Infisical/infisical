import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";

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

// A passkey belongs to a user, not an org, so no plan applies: the same cap holds on every instance.
export const MAX_PASSKEYS_PER_USER = 20;

export class WebAuthnCredential {
  private constructor(
    readonly id: string,
    readonly userId: string,
    readonly credentialId: string,
    readonly publicKey: string,
    private signCount: number,
    readonly transports: string[] | null,
    private currentName: string | null,
    private lastUse: Date | null,
    readonly createdAt: Date
  ) {}

  static restore(record: TWebAuthnCredentialRecord): WebAuthnCredential {
    return new WebAuthnCredential(
      record.id,
      record.userId,
      record.credentialId,
      record.publicKey,
      record.counter,
      record.transports,
      record.name,
      record.lastUsedAt,
      record.createdAt
    );
  }

  static assertCanRegisterAnother(registeredCount: number): void {
    if (registeredCount < MAX_PASSKEYS_PER_USER) return;
    throw new RuleViolationError({
      name: "ResourceLimitExceeded",
      message: `You already have the maximum of ${MAX_PASSKEYS_PER_USER} passkeys. Remove passkeys you no longer use before registering another.`,
      details: { max: MAX_PASSKEYS_PER_USER, used: registeredCount, adding: 1 }
    });
  }

  get counter(): number {
    return this.signCount;
  }

  get name(): string | null {
    return this.currentName;
  }

  get lastUsedAt(): Date | null {
    return this.lastUse;
  }

  assertOwnedBy(userId: string): void {
    if (this.userId !== userId) {
      throw new PermissionDeniedError({ message: "Credential does not belong to this user" });
    }
  }

  // An empty name keeps the current one.
  rename(name?: string): void {
    this.currentName = name || this.currentName;
  }

  recordUse({ counter, at }: { counter: number; at: Date }): void {
    this.signCount = counter;
    this.lastUse = at;
  }

  toJSON(): TWebAuthnCredentialRecord {
    return {
      id: this.id,
      userId: this.userId,
      credentialId: this.credentialId,
      publicKey: this.publicKey,
      counter: this.signCount,
      transports: this.transports,
      name: this.currentName,
      lastUsedAt: this.lastUse,
      createdAt: this.createdAt
    };
  }
}
