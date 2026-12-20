import { ExternalSystemError } from "@app/domains/lib/errors";

import { RootKey } from "./root-key";
import { RootKeyCiphertext } from "./root-key-ciphertext";
import { FIRST_INTERNAL_ROOT_KEY_VERSION } from "./root-key-config";

// The root keys a pod unwrapped at boot, one per version: the active one encrypts, every one decrypts what it wrote.
// Held in memory only. RootKeyRing describes the same keys as stored: KEK-wrapped rows, several per version.
export class LiveRootKeys {
  private constructor(
    private readonly loadedKeys: ReadonlyMap<number, RootKey>,
    readonly writeVersion: number
  ) {}

  static of(keys: { version: number; rootKey: RootKey }[], writeVersion: number): LiveRootKeys {
    const loadedKeys = new Map<number, RootKey>();
    for (const { version, rootKey } of keys) {
      const existing = loadedKeys.get(version);
      // Two copies of one version that open to different bytes mean the table is damaged; either choice loses data.
      if (existing && !existing.equals(rootKey)) {
        throw new ExternalSystemError({
          message: `Two stored copies of root key version ${version} hold different keys, so the instance cannot tell which one encrypted its data.`
        });
      }
      loadedKeys.set(version, rootKey);
    }
    if (!loadedKeys.has(writeVersion)) {
      throw new ExternalSystemError({
        message: `Root key version ${writeVersion} encrypts new values, but this instance could not load it.`
      });
    }
    return new LiveRootKeys(loadedKeys, writeVersion);
  }

  // An instance that has never rotated its root key.
  static single(rootKey: RootKey): LiveRootKeys {
    return LiveRootKeys.of([{ version: FIRST_INTERNAL_ROOT_KEY_VERSION, rootKey }], FIRST_INTERNAL_ROOT_KEY_VERSION);
  }

  get versions(): number[] {
    return [...this.loadedKeys.keys()].sort((a, b) => a - b);
  }

  // Only for wrapping it under another KEK or HSM; values are encrypted through encrypt().
  get writeKey(): RootKey {
    return this.loadedKeys.get(this.writeVersion) as RootKey;
  }

  // Only for wrapping it under another KEK, as writeKey.
  keyFor(version: number): RootKey | null {
    return this.loadedKeys.get(version) ?? null;
  }

  has(version: number): boolean {
    return this.loadedKeys.has(version);
  }

  // Root key 1 output is byte-identical to before rotation existed, so pods of the previous release read it.
  encrypt(plainText: Buffer): Buffer<ArrayBuffer> {
    return RootKeyCiphertext.encode(this.writeKey.encrypt(plainText), this.writeVersion);
  }

  // Throws RootKeyCiphertextUndecryptableError, naming any version this pod has not loaded.
  decrypt(cipherText: Buffer): Buffer<ArrayBuffer> {
    return RootKeyCiphertext.open(cipherText, (version) => this.loadedKeys.get(version) ?? null);
  }

  cookieSigningKey(): string {
    return this.writeKey.cookieSigningKey();
  }
}
