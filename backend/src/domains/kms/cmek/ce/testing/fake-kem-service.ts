import { createHash, createHmac, randomBytes } from "node:crypto";

import { KemWrappedKeyInvalidError } from "@app/lib/crypto/kem/kem";
import { KemAlgorithm, TKemFns } from "@app/lib/crypto/kem/types";

const TAG_BYTES = 32;

const publicKeyOf = (privateKey: Buffer) => createHash("sha256").update("public").update(privateKey).digest();
const secretOf = (publicKey: Buffer, ciphertext: Buffer) =>
  createHash("sha256").update(publicKey).update(ciphertext).digest();
const tagOf = (publicKey: Buffer, plaintext: Buffer) => createHmac("sha256", publicKey).update(plaintext).digest();

// Real ML-KEM runs an OpenSSL build only the backend image has. This one has no secrecy, but like the real one it only
// round-trips with the matching key and refuses a wrapped key it can't authenticate.
export const fakeKemService = (algorithm: KemAlgorithm): TKemFns => ({
  generatePrivateKey: async () => Buffer.concat([Buffer.from(algorithm), randomBytes(32)]),
  getPublicKeyFromPrivateKey: async (privateKey) => Buffer.from(publicKeyOf(privateKey)),
  validatePrivateKey: async () => undefined,
  encapsulate: async (publicKey) => {
    const ciphertext = Buffer.from(randomBytes(32));
    return { ciphertext, sharedSecret: Buffer.from(secretOf(publicKey, ciphertext)) };
  },
  decapsulate: async (privateKey, ciphertext) => Buffer.from(secretOf(publicKeyOf(privateKey), ciphertext)),
  wrapKey: async (publicKey, plaintext) => Buffer.concat([tagOf(publicKey, plaintext), plaintext]),
  unwrapKey: async (privateKey, wrappedKey) => {
    const plaintext = Buffer.from(wrappedKey.subarray(TAG_BYTES));
    if (!tagOf(publicKeyOf(privateKey), plaintext).equals(wrappedKey.subarray(0, TAG_BYTES))) {
      throw new KemWrappedKeyInvalidError();
    }
    return plaintext;
  }
});
