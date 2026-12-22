import { RootKey } from "./root-key";
import { RootKeyCiphertextUndecryptableError } from "./root-key-ciphertext-undecryptable-error";
import { FIRST_INTERNAL_ROOT_KEY_VERSION } from "./root-key-config";

// Frozen wire format. Root key 1: raw AES-GCM, iv(12)||ct||tag(16), as stored before rotation. Root key 2+: the same
// plus [u32BE version]["r02"]; "r02", not KMS ciphertext's "v02", so neither format is read as the other.
const ROOT_KEY_CIPHERTEXT_MARKER = "r02";
const MARKER_LENGTH = 3;
const VERSION_LENGTH = 4;
const TRAILER_LENGTH = VERSION_LENGTH + MARKER_LENGTH;
const MIN_AES_GCM_BLOB_LENGTH = 12 + 16;
const MAX_ROOT_KEY_VERSION = 0xffffffff;

export class RootKeyCiphertext {
  private constructor(
    readonly cipherText: Buffer,
    readonly keyVersion: number
  ) {}

  // Root key 1 writes no trailer, so a pod of the previous release can still read what root key 1 encrypts.
  static encode(encryptedBlob: Buffer, keyVersion: number): Buffer<ArrayBuffer> {
    if (!Number.isInteger(keyVersion) || keyVersion < 1 || keyVersion > MAX_ROOT_KEY_VERSION) {
      throw new RangeError(`Root key version must be an integer from 1 to ${MAX_ROOT_KEY_VERSION}, got ${keyVersion}`);
    }
    if (keyVersion === FIRST_INTERNAL_ROOT_KEY_VERSION) return Buffer.from(encryptedBlob);
    const version = Buffer.alloc(VERSION_LENGTH);
    version.writeUInt32BE(keyVersion, 0);
    return Buffer.concat([encryptedBlob, version, Buffer.from(ROOT_KEY_CIPHERTEXT_MARKER, "utf8")]);
  }

  // The readings worth trying, in order. A root key 1 value ends in random tag bytes that can spell a trailer by
  // chance, so a trailer is only a hint: the whole value read as root key 1 always comes last.
  static readings(blob: Buffer): RootKeyCiphertext[] {
    const whole = new RootKeyCiphertext(blob, FIRST_INTERNAL_ROOT_KEY_VERSION);
    if (blob.length < MIN_AES_GCM_BLOB_LENGTH + TRAILER_LENGTH) return [whole];
    if (blob.subarray(-MARKER_LENGTH).toString("utf8") !== ROOT_KEY_CIPHERTEXT_MARKER) return [whole];
    const keyVersion = blob.readUInt32BE(blob.length - TRAILER_LENGTH);
    return [new RootKeyCiphertext(blob.subarray(0, -TRAILER_LENGTH), keyVersion), whole];
  }

  // AES-GCM rejects a wrong key or a misread split, so a chance trailer falls through to root key 1.
  static open(blob: Buffer, keyFor: (keyVersion: number) => RootKey | null): Buffer<ArrayBuffer> {
    const missingVersions: number[] = [];
    let lastError: unknown;
    for (const reading of RootKeyCiphertext.readings(blob)) {
      const rootKey = keyFor(reading.keyVersion);
      if (!rootKey) {
        missingVersions.push(reading.keyVersion);
      } else {
        try {
          return rootKey.decrypt(reading.cipherText);
        } catch (error) {
          lastError = error;
        }
      }
    }
    throw new RootKeyCiphertextUndecryptableError(missingVersions, lastError);
  }
}
