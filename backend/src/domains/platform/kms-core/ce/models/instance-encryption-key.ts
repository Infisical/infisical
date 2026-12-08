import { createHash } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBase64 } from "@app/lib/base64";
import { symmetricCipherService, SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { isBase64EncryptionKey } from "@app/lib/crypto/encryption-key-format";

import { RootKey } from "./root-key";

const KEK_LABEL_DOMAIN = "infisical:kek-fingerprint:v1";

const FIPS_KEY_HINT = "You can generate a 256-bit key using the following command: `openssl rand -base64 32`";

export type TInstanceEncryptionKeyEnv = {
  ENCRYPTION_KEY?: string;
  ROOT_ENCRYPTION_KEY?: string;
};

// The env key (KEK) that wraps the root key under the software strategy.
export class InstanceEncryptionKey {
  private constructor(private readonly buffer: Buffer) {}

  // Keep this the only copy of the rule: a rotation predicts the key a booting instance will compute from the value
  // it hands the operator, so a second copy could drift into a key that doesn't boot.
  static fromEnv(env: TInstanceEncryptionKeyEnv): InstanceEncryptionKey {
    const encryptionKey = env.ENCRYPTION_KEY || env.ROOT_ENCRYPTION_KEY;
    if (!encryptionKey) {
      throw new RuleViolationError({
        message: "Instance encryption key not found. Did you set the ENCRYPTION_KEY environment variable?"
      });
    }

    // A base64 256-bit ENCRYPTION_KEY is read as base64 even when the env reaching here was not relabelled (scripts,
    // tests), so it resolves to the bytes a booting instance resolves.
    const isUtf8Key = Boolean(env.ENCRYPTION_KEY) && !isBase64EncryptionKey(env.ENCRYPTION_KEY);
    const buffer = Buffer.from(encryptionKey, isUtf8Key ? "utf8" : "base64");
    if (buffer.length !== 32) {
      throw new RuleViolationError({
        message: `The configured encryption key resolves to ${buffer.length} bytes, but 32 are required. Generate a 256-bit key with 'openssl rand -base64 32'.`
      });
    }

    return new InstanceEncryptionKey(buffer);
  }

  // The operator sets the value as ENCRYPTION_KEY in every mode.
  static fromRotationValue(value: string): InstanceEncryptionKey {
    return InstanceEncryptionKey.fromEnv({ ENCRYPTION_KEY: value });
  }

  static assertConfigured(env: TInstanceEncryptionKeyEnv, isFipsEnabled: boolean): void {
    if (isFipsEnabled) {
      // Under FIPS the env moves ENCRYPTION_KEY into ROOT_ENCRYPTION_KEY, so check that too.
      const key = env.ENCRYPTION_KEY ?? env.ROOT_ENCRYPTION_KEY;
      if (!key) {
        throw new RuleViolationError({
          message: `FIPS mode is enabled, but the ENCRYPTION_KEY environment variable is not set.\n${FIPS_KEY_HINT}`
        });
      }
      if (!isBase64(key)) {
        throw new RuleViolationError({
          message: `FIPS mode is enabled, but the ENCRYPTION_KEY environment variable is not a base64 encoded 256-bit key.\n${FIPS_KEY_HINT}`
        });
      }
      if (Buffer.from(key, "base64").length * 8 !== 256) {
        throw new RuleViolationError({
          message: `FIPS mode is enabled, but the ENCRYPTION_KEY environment variable is not a 256-bit key.\n${FIPS_KEY_HINT}`
        });
      }
    }
    if (!env.ROOT_ENCRYPTION_KEY && !env.ENCRYPTION_KEY) {
      throw new RuleViolationError({
        message:
          "Root KMS encryption strategy is set to software. Please set the ENCRYPTION_KEY environment variable and restart your deployment.\nYou can enable HSM encryption in the Server Console."
      });
    }
  }

  static assertConfiguredForSwitch(env: TInstanceEncryptionKeyEnv): void {
    if (!env.ROOT_ENCRYPTION_KEY && !env.ENCRYPTION_KEY) {
      throw new RuleViolationError({
        message:
          "Root KMS encryption strategy is set to software. Please set the ENCRYPTION_KEY environment variable and restart your deployment before trying to update the encryption strategy to software mode."
      });
    }
  }

  // Only for matching a restored dump to an archived key, never a lookup key. Truncated SHA-256 of a 128+ bit key
  // isn't reversible, so it's safe to log and expose.
  get label(): string {
    return createHash("sha256").update(KEK_LABEL_DOMAIN).update(this.buffer).digest("hex").slice(0, 32);
  }

  wrapRootKey(rootKey: RootKey): Buffer {
    return symmetricCipherService(SymmetricKeyAlgorithm.AES_GCM_256).encrypt(rootKey.exportForWrapping(), this.buffer);
  }

  unwrapRootKey(encryptedRootKey: Buffer): RootKey {
    return RootKey.fromBytes(
      symmetricCipherService(SymmetricKeyAlgorithm.AES_GCM_256).decrypt(encryptedRootKey, this.buffer)
    );
  }
}
