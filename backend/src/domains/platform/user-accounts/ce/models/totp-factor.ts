import { RuleViolationError } from "@app/domains/lib/errors";

export type TTotpFactorRecord = {
  id: string;
  userId: string;
  encryptedSecret: Buffer;
  isVerified: boolean;
};

// An authenticator app: a secret, kept encrypted, that the user proves they hold before it counts.
export class TotpFactor {
  private constructor(private record: TTotpFactorRecord) {}

  static restore(record: TTotpFactorRecord): TotpFactor {
    return new TotpFactor({ ...record });
  }

  get id(): string {
    return this.record.id;
  }

  get userId(): string {
    return this.record.userId;
  }

  get encryptedSecret(): Buffer {
    return this.record.encryptedSecret;
  }

  get isVerified(): boolean {
    return this.record.isVerified;
  }

  assertVerified(): void {
    if (!this.record.isVerified) {
      throw new RuleViolationError({ message: "TOTP configuration has not been verified" });
    }
  }

  markVerified(): void {
    if (this.record.isVerified) {
      throw new RuleViolationError({ message: "TOTP configuration has already been verified" });
    }
    this.record = { ...this.record, isVerified: true };
  }

  toJSON(): TTotpFactorRecord {
    return { ...this.record };
  }
}
