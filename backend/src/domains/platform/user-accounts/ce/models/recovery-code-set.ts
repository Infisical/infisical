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
  decrypt(cipherText: Buffer): Promise<Buffer>;
};

const RECOVERY_CODES_PER_SET = 10;

const generateCode = () => String(crypto.randomInt(10 ** 7, 10 ** 8 - 1));

const pack = (codes: string[]) => Buffer.from(codes.join(","));

// A user's one-time recovery codes. The codes live encrypted; a fresh set replaces the old one entirely.
export class RecoveryCodeSet {
  private constructor(
    readonly id: string,
    readonly userId: string,
    private currentEncryptedRecoveryCodes: Buffer
  ) {}

  static restore(record: TRecoveryCodeSetRecord): RecoveryCodeSet {
    return new RecoveryCodeSet(record.id, record.userId, record.encryptedRecoveryCodes);
  }

  // The new set and its codes in the clear, to show the user once.
  static generate(userId: string, cipher: TRecoveryCodeCipher): { set: RecoveryCodeSet; codes: string[] } {
    const codes = Array.from({ length: RECOVERY_CODES_PER_SET }).map(generateCode);
    return {
      set: new RecoveryCodeSet(randomUUID(), userId, cipher.encrypt(pack(codes))),
      codes
    };
  }

  get encryptedRecoveryCodes(): Buffer {
    return this.currentEncryptedRecoveryCodes;
  }

  async codes(cipher: TRecoveryCodeCipher): Promise<string[]> {
    return (await cipher.decrypt(this.currentEncryptedRecoveryCodes)).toString().split(",").filter(Boolean);
  }

  async consume(code: string, cipher: TRecoveryCodeCipher): Promise<void> {
    const codes = await this.codes(cipher);
    const remaining = codes.filter((candidate) => candidate !== code);
    if (remaining.length === codes.length) throw new PermissionDeniedError({ message: "Invalid recovery code" });
    this.currentEncryptedRecoveryCodes = cipher.encrypt(pack(remaining));
  }

  toJSON(): TRecoveryCodeSetRecord {
    return { id: this.id, userId: this.userId, encryptedRecoveryCodes: this.currentEncryptedRecoveryCodes };
  }
}
