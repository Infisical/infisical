import { authenticator } from "otplib";

import { RuleViolationError } from "@app/domains/lib/errors";

export type TTotpFactorRecord = {
  id: string;
  userId: string;
  encryptedSecret: Buffer;
  isVerified: boolean;
};

// Accepts the code before and after the current one, so a phone clock a little off still works.
authenticator.options = { window: 1 };

// An authenticator app: a secret, kept encrypted, that the user proves they hold before it counts.
export class TotpFactor {
  private constructor(
    readonly id: string,
    readonly userId: string,
    readonly encryptedSecret: Buffer,
    private verified: boolean
  ) {}

  static restore(record: TTotpFactorRecord): TotpFactor {
    return new TotpFactor(record.id, record.userId, record.encryptedSecret, record.isVerified);
  }

  get isVerified(): boolean {
    return this.verified;
  }

  async secret(decrypt: (cipherText: Buffer) => Promise<Buffer>): Promise<string> {
    return (await decrypt(this.encryptedSecret)).toString();
  }

  async matches(totp: string, decrypt: (cipherText: Buffer) => Promise<Buffer>): Promise<boolean> {
    return authenticator.verify({ token: totp, secret: await this.secret(decrypt) });
  }

  assertVerified(): void {
    if (!this.verified) {
      throw new RuleViolationError({ message: "TOTP configuration has not been verified" });
    }
  }

  markVerified(): void {
    if (this.verified) {
      throw new RuleViolationError({ message: "TOTP configuration has already been verified" });
    }
    this.verified = true;
  }

  toJSON(): TTotpFactorRecord {
    return {
      id: this.id,
      userId: this.userId,
      encryptedSecret: this.encryptedSecret,
      isVerified: this.verified
    };
  }
}
