export enum KemAlgorithm {
  ML_KEM_512 = "ML_KEM_512",
  ML_KEM_768 = "ML_KEM_768",
  ML_KEM_1024 = "ML_KEM_1024"
}

export class KemPrivateKeyInvalidError extends Error {
  constructor(
    message = "Invalid private key material. Provide an ML-KEM private key in RFC 9935 PKCS#8 DER format (seed, expandedKey, or both)."
  ) {
    super(message);
    this.name = "KemPrivateKeyInvalidError";
  }
}

export type TKemFns = {
  generatePrivateKey: () => Promise<Buffer<ArrayBuffer>>;
  getPublicKeyFromPrivateKey: (privateKey: Buffer) => Promise<Buffer<ArrayBuffer>>;
  validatePrivateKey: (privateKey: Buffer) => Promise<void>;
  encapsulate: (publicKey: Buffer) => Promise<{ ciphertext: Buffer<ArrayBuffer>; sharedSecret: Buffer<ArrayBuffer> }>;
  decapsulate: (privateKey: Buffer, ciphertext: Buffer) => Promise<Buffer<ArrayBuffer>>;
  wrapKey: (publicKey: Buffer, plaintext: Buffer) => Promise<Buffer<ArrayBuffer>>;
  unwrapKey: (privateKey: Buffer, wrappedKey: Buffer) => Promise<Buffer<ArrayBuffer>>;
};
