import { randomUUID } from "node:crypto";

import { PermissionDeniedError } from "@app/domains/lib/errors";
import { crypto } from "@app/lib/crypto/cryptography";

export type TRecoveryCodeSetRecord = {
  id: string;
  userId: string;
  encryptedRecoveryCodes: Buffer;
};

// The root key's encryption, passed in by the service: the set never holds a key.
export type TRecoveryCodeCipher = {
  encrypt(plainText: Buffer): Buffer;
  decrypt(cipherText: Buffer): Buffer;
};

const RECOVERY_CODES_PER_SET = 10;

const generateCode = () => String(crypto.randomInt(10 ** 7, 10 ** 8 - 1));

const pack = (codes: string[]) => Buffer.from(codes.join(","));

// A user's one-time recovery codes. The codes live encrypted; a fresh set replaces the old one entirely.
export class RecoveryCodeSet {
  private constructor(private record: TRecoveryCodeSetRecord) {}

  static restore(record: TRecoveryCodeSetRecord): RecoveryCodeSet {
    return new RecoveryCodeSet({ ...record });
  }

  // The new set and its codes in the clear, to show the user once.
  static generate(userId: string, cipher: TRecoveryCodeCipher): { set: RecoveryCodeSet; codes: string[] } {
    const codes = Array.from({ length: RECOVERY_CODES_PER_SET }).map(generateCode);
    return {
      set: new RecoveryCodeSet({ id: randomUUID(), userId, encryptedRecoveryCodes: cipher.encrypt(pack(codes)) }),
      codes
    };
  }

  get id(): string {
    return this.record.id;
  }

  get userId(): string {
    return this.record.userId;
  }

  get encryptedRecoveryCodes(): Buffer {
    return this.record.encryptedRecoveryCodes;
  }

  codes(cipher: TRecoveryCodeCipher): string[] {
    return cipher.decrypt(this.record.encryptedRecoveryCodes).toString().split(",").filter(Boolean);
  }

  // Spends the code, which then never matches again.
  consume(code: string, cipher: TRecoveryCodeCipher): void {
    const codes = this.codes(cipher);
    const remaining = codes.filter((candidate) => candidate !== code);
    if (remaining.length === codes.length) throw new PermissionDeniedError({ message: "Invalid recovery code" });
    this.record = { ...this.record, encryptedRecoveryCodes: cipher.encrypt(pack(remaining)) };
  }

  toJSON(): TRecoveryCodeSetRecord {
    return { ...this.record };
  }
}
