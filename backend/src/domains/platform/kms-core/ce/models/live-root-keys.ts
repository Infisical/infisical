import { ExternalSystemError } from "@app/domains/lib/errors";

import { RootKey } from "./root-key";
import { RootKeyCiphertext } from "./root-key-ciphertext";
import { FIRST_INTERNAL_ROOT_KEY_VERSION } from "./root-key-config";

const differentCopiesError = (version: number) =>
  new ExternalSystemError({
    message: `Two stored copies of root key version ${version} hold different keys, so the instance cannot tell which one encrypted its data.`
  });

// The root keys a pod holds, one per version: the active one encrypts, every one decrypts what it wrote. Held in
// memory only, and one instance per pod shared by every service, so a key admitted after boot reaches all of them.
// RootKeyRing describes the same keys as stored: KEK-wrapped rows, several per version.
export class LiveRootKeys {
  private constructor(
    private readonly loadedKeys: Map<number, RootKey>,
    readonly writeVersion: number
  ) {}

  static of(keys: { version: number; rootKey: RootKey }[], writeVersion: number): LiveRootKeys {
    const loadedKeys = new Map<number, RootKey>();
    for (const { version, rootKey } of keys) {
      const existing = loadedKeys.get(version);
      // Two copies of one version that open to different bytes mean the table is damaged; either choice loses data.
      if (existing && !existing.equals(rootKey)) throw differentCopiesError(version);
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

  get newestVersion(): number {
    return Math.max(...this.loadedKeys.keys());
  }

  // A root key another pod promoted after this one booted, for decrypting what that pod wrote. The write key stays
  // the one this pod booted with: only a restart moves it (and the cookie key derived from it).
  admit(version: number, rootKey: RootKey): void {
    const existing = this.loadedKeys.get(version);
    if (existing && !existing.equals(rootKey)) throw differentCopiesError(version);
    this.loadedKeys.set(version, rootKey);
  }

  // Root key 1 output is byte-identical to before rotation existed, so pods of the previous release read it.
  encrypt(plainText: Buffer): Buffer<ArrayBuffer> {
    return RootKeyCiphertext.encode(this.writeKey.encrypt(plainText), this.writeVersion);
  }

  // Throws RootKeyCiphertextUndecryptableError, naming any version this pod has not loaded.
  decrypt(cipherText: Buffer): Buffer<ArrayBuffer> {
    return RootKeyCiphertext.open(cipherText, (version) => this.loadedKeys.get(version) ?? null);
  }

  // Read from the trailer, without decrypting. A root key 1 value whose tag spells the write key's trailer by chance
  // (about one in 2^56) reads as already on it.
  isOnWriteKey(cipherText: Buffer): boolean {
    return RootKeyCiphertext.readings(cipherText)[0].keyVersion === this.writeVersion;
  }

  // The same value sealed with the write key, for a copy that must not keep an older root key alive.
  reseal(cipherText: Buffer): Buffer<ArrayBuffer> {
    return this.encrypt(this.decrypt(cipherText));
  }

  cookieSigningKey(): string {
    return this.writeKey.cookieSigningKey();
  }
}
