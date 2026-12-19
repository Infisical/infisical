import nodeCrypto from "node:crypto";

import { SecretEncryptionAlgo } from "@app/db/schemas";
import { crypto } from "@app/lib/crypto/cryptography";
import {
  opensslDecapsulate,
  opensslDerivePublicKey,
  opensslEncapsulate,
  opensslGenpkey,
  PqcOpenSslExitError
} from "@app/lib/crypto/pqc/pqc-openssl";
import { BadRequestError } from "@app/lib/errors";

import { KemAlgorithm, KemPrivateKeyInvalidError, TKemFns } from "./types";

const KEM_SHARED_SECRET_BYTES = 32;
const KEM_SEED_BYTES = 64;
const KEM_WRAP_VERSION = 0x01;
const KEM_WRAP_HEADER_BYTES = 2;
const KEM_WRAP_IV_BYTES = 12;
const KEM_WRAP_AUTH_TAG_BYTES = 16;
const KEM_WRAP_KEK_BYTES = 32;
const KEM_WRAP_INFO_PREFIX = "infisical-kms-ml-kem-wrap-v1:";

export const MAX_KEM_CIPHERTEXT_BYTES = 1568;
export const MAX_KEM_WRAP_PLAINTEXT_BYTES = 64 * 1024;
export const MAX_KEM_WRAPPED_KEY_BYTES =
  KEM_WRAP_HEADER_BYTES +
  MAX_KEM_CIPHERTEXT_BYTES +
  KEM_WRAP_IV_BYTES +
  KEM_WRAP_AUTH_TAG_BYTES +
  MAX_KEM_WRAP_PLAINTEXT_BYTES;

type TKemAlgorithmConfig = {
  opensslName: string;
  oidDerHex: string;
  algId: number;
  ciphertextBytes: number;
  publicKeyBytes: number;
  expandedKeyBytes: number;
};

const KEM_ALGORITHM_CONFIG: Record<KemAlgorithm, TKemAlgorithmConfig> = {
  [KemAlgorithm.ML_KEM_512]: {
    opensslName: "ML-KEM-512",
    oidDerHex: "608648016503040401",
    algId: 1,
    ciphertextBytes: 768,
    publicKeyBytes: 800,
    expandedKeyBytes: 1632
  },
  [KemAlgorithm.ML_KEM_768]: {
    opensslName: "ML-KEM-768",
    oidDerHex: "608648016503040402",
    algId: 2,
    ciphertextBytes: 1088,
    publicKeyBytes: 1184,
    expandedKeyBytes: 2400
  },
  [KemAlgorithm.ML_KEM_1024]: {
    opensslName: "ML-KEM-1024",
    oidDerHex: "608648016503040403",
    algId: 3,
    ciphertextBytes: 1568,
    publicKeyBytes: 1568,
    expandedKeyBytes: 3168
  }
};

const KEM_OID_HEX_TO_ALGORITHM: Record<string, KemAlgorithm> = Object.fromEntries(
  Object.entries(KEM_ALGORITHM_CONFIG).map(([algorithm, config]) => [config.oidDerHex, algorithm as KemAlgorithm])
);

const KEM_ALGORITHMS = new Set<string>(Object.values(KemAlgorithm));

export const isKemAlgorithm = (algorithm: string): algorithm is KemAlgorithm => KEM_ALGORITHMS.has(algorithm);

const MAX_DER_NESTING_DEPTH = 16;

const readCanonicalDerTlv = (buf: Buffer, offset: number): { tag: number; value: Buffer; end: number } | null => {
  if (offset + 2 > buf.length) return null;
  const firstTagByte = buf[offset];
  let lenOffset = offset + 1;
  if (firstTagByte % 32 === 31) {
    if (lenOffset >= buf.length || buf[lenOffset] === 0x80) return null;
    let tagNum = 0;
    let bytesRead = 0;
    while (lenOffset < buf.length) {
      const b = buf[lenOffset];
      lenOffset += 1;
      bytesRead += 1;
      if (bytesRead > 4) return null;
      tagNum = tagNum * 128 + (b % 128);
      if (b < 128) break;
      if (lenOffset >= buf.length) return null;
    }
    if (tagNum < 31) return null;
  }

  if (lenOffset >= buf.length) return null;
  const lenByte = buf[lenOffset];
  let contentStart = lenOffset + 1;
  let contentLength = lenByte;

  if (lenByte >= 128) {
    const numLengthBytes = lenByte - 128;
    if (numLengthBytes === 0 || numLengthBytes > 4 || contentStart + numLengthBytes > buf.length) {
      return null;
    }
    if (buf[contentStart] === 0) {
      return null;
    }
    contentLength = 0;
    for (let i = 0; i < numLengthBytes; i += 1) {
      contentLength = contentLength * 256 + buf[contentStart + i];
    }
    if (contentLength < 128) {
      return null;
    }
    contentStart += numLengthBytes;
  }

  const end = contentStart + contentLength;
  if (end > buf.length) return null;
  return { tag: firstTagByte, value: buf.subarray(contentStart, end), end };
};

const hasCanonicalDerTree = (buf: Buffer, depth = 0): boolean => {
  if (depth > MAX_DER_NESTING_DEPTH) return false;
  let offset = 0;
  while (offset < buf.length) {
    const tlv = readCanonicalDerTlv(buf, offset);
    if (!tlv) return false;
    const isConstructed = Math.floor(tlv.tag / 32) % 2 === 1;
    if (isConstructed && !hasCanonicalDerTree(tlv.value, depth + 1)) return false;
    offset = tlv.end;
  }
  return offset === buf.length;
};

type TParsedMlKemPkcs8 = {
  algorithm: KemAlgorithm;
  innerKeyBytes: Buffer;
  embeddedPublicKey: Buffer | null;
};

const parseCanonicalMlKemPkcs8 = (der: Buffer): TParsedMlKemPkcs8 | null => {
  const outer = readCanonicalDerTlv(der, 0);
  if (!outer || outer.tag !== 0x30 || outer.end !== der.length) return null;

  const seq = outer.value;
  const versionTlv = readCanonicalDerTlv(seq, 0);
  if (!versionTlv || versionTlv.tag !== 0x02 || versionTlv.value.length !== 1) return null;
  const version = versionTlv.value[0];
  if (version !== 0 && version !== 1) return null;

  const algTlv = readCanonicalDerTlv(seq, versionTlv.end);
  if (!algTlv || algTlv.tag !== 0x30) return null;
  const oidTlv = readCanonicalDerTlv(algTlv.value, 0);
  if (!oidTlv || oidTlv.tag !== 0x06 || oidTlv.end !== algTlv.value.length) return null;
  const detectedAlgorithm = KEM_OID_HEX_TO_ALGORITHM[oidTlv.value.toString("hex")] ?? null;
  if (!detectedAlgorithm) return null;

  const privateKeyTlv = readCanonicalDerTlv(seq, algTlv.end);
  if (!privateKeyTlv || privateKeyTlv.tag !== 0x04) return null;

  let offset = privateKeyTlv.end;
  if (offset < seq.length && seq[offset] === 0xa0) {
    const attrsTlv = readCanonicalDerTlv(seq, offset);
    if (!attrsTlv || !hasCanonicalDerTree(attrsTlv.value)) return null;
    offset = attrsTlv.end;
  }

  let embeddedPublicKey: Buffer | null = null;
  if (offset < seq.length && seq[offset] === 0x81) {
    if (version !== 1) return null;
    const pubTlv = readCanonicalDerTlv(seq, offset);
    if (!pubTlv || pubTlv.value.length < 2 || pubTlv.value[0] !== 0x00) return null;
    embeddedPublicKey = pubTlv.value.subarray(1);
    offset = pubTlv.end;
  }

  if (offset !== seq.length) return null;
  if (version === 1 && !embeddedPublicKey) return null;

  return {
    algorithm: detectedAlgorithm,
    innerKeyBytes: privateKeyTlv.value,
    embeddedPublicKey
  };
};

const parseMlKemInnerKey = (inner: Buffer, expandedKeyBytes: number): boolean => {
  const top = readCanonicalDerTlv(inner, 0);
  if (!top || top.end !== inner.length) return false;
  if (top.tag === 0x80 && top.value.length === KEM_SEED_BYTES) return true;
  if (top.tag === 0x04 && top.value.length === expandedKeyBytes) return true;
  if (top.tag === 0x30) {
    const seedTlv = readCanonicalDerTlv(top.value, 0);
    if (!seedTlv || seedTlv.tag !== 0x04 || seedTlv.value.length !== KEM_SEED_BYTES) return false;
    const expandedTlv = readCanonicalDerTlv(top.value, seedTlv.end);
    if (!expandedTlv || expandedTlv.tag !== 0x04 || expandedTlv.value.length !== expandedKeyBytes) return false;
    return expandedTlv.end === top.value.length;
  }
  return false;
};

const extractRawPublicKeyFromSpki = (spkiDer: Buffer): Buffer | null => {
  const outer = readCanonicalDerTlv(spkiDer, 0);
  if (!outer || outer.tag !== 0x30 || outer.end !== spkiDer.length) return null;
  const algTlv = readCanonicalDerTlv(outer.value, 0);
  if (!algTlv || algTlv.tag !== 0x30) return null;
  const bitStringTlv = readCanonicalDerTlv(outer.value, algTlv.end);
  if (
    !bitStringTlv ||
    bitStringTlv.tag !== 0x03 ||
    bitStringTlv.end !== outer.value.length ||
    bitStringTlv.value.length < 2 ||
    bitStringTlv.value[0] !== 0x00
  ) {
    return null;
  }
  return bitStringTlv.value.subarray(1);
};

const isKeyDecodeExitError = (err: PqcOpenSslExitError): boolean => {
  if (err.code === 126 || err.code === 127) return false;
  if (
    /cannot open shared object|symbol lookup error|fetch failed|unable to load provider|algorithm .* not found/i.test(
      err.stderr
    )
  ) {
    return false;
  }
  return /could not find private key|invalid key|unable to load|error reading|asn1|decoding|bad /i.test(err.stderr);
};

export class KemWrappedKeyInvalidError extends Error {
  constructor(message = "The wrapped key could not be unwrapped with this key.", cause?: unknown) {
    super(message, { cause });
    this.name = "KemWrappedKeyInvalidError";
  }
}

const deriveWrapKey = (algorithm: KemAlgorithm, sharedSecret: Buffer, kemCiphertext: Buffer): Buffer => {
  const info = Buffer.from(`${KEM_WRAP_INFO_PREFIX}${algorithm}`, "utf8");
  return Buffer.from(nodeCrypto.hkdfSync("sha256", sharedSecret, kemCiphertext, info, KEM_WRAP_KEK_BYTES));
};

export const kemService = (algorithm: KemAlgorithm): TKemFns => {
  const config = KEM_ALGORITHM_CONFIG[algorithm];

  const generatePrivateKey = () => opensslGenpkey(config.opensslName);

  const getPublicKeyFromPrivateKey = (privateKey: Buffer) => opensslDerivePublicKey(privateKey);

  const validatePrivateKey = async (privateKey: Buffer): Promise<void> => {
    const parsed = parseCanonicalMlKemPkcs8(privateKey);
    if (!parsed) {
      throw new KemPrivateKeyInvalidError();
    }
    if (parsed.algorithm !== algorithm) {
      throw new KemPrivateKeyInvalidError(
        `Key material does not match the declared algorithm. Expected ${config.opensslName} but the key is ${KEM_ALGORITHM_CONFIG[parsed.algorithm].opensslName}.`
      );
    }
    if (!parseMlKemInnerKey(parsed.innerKeyBytes, config.expandedKeyBytes)) {
      throw new KemPrivateKeyInvalidError();
    }
    if (parsed.embeddedPublicKey && parsed.embeddedPublicKey.length !== config.publicKeyBytes) {
      throw new KemPrivateKeyInvalidError();
    }

    let derivedSpki: Buffer;
    try {
      derivedSpki = await opensslDerivePublicKey(privateKey);
    } catch (err) {
      if (err instanceof PqcOpenSslExitError && isKeyDecodeExitError(err)) {
        throw new KemPrivateKeyInvalidError();
      }
      throw err;
    }

    if (parsed.embeddedPublicKey) {
      const derivedRawPublicKey = extractRawPublicKeyFromSpki(derivedSpki);
      if (!derivedRawPublicKey || !parsed.embeddedPublicKey.equals(derivedRawPublicKey)) {
        throw new KemPrivateKeyInvalidError(
          "Invalid private key material. The embedded ML-KEM public key does not match the private key."
        );
      }
    }
  };

  const encapsulate = async (publicKey: Buffer) => {
    const result = await opensslEncapsulate(publicKey);
    if (result.ciphertext.length !== config.ciphertextBytes || result.sharedSecret.length !== KEM_SHARED_SECRET_BYTES) {
      throw new Error(
        `Unexpected ML-KEM encapsulation output size for ${algorithm}: ciphertext=${result.ciphertext.length}, sharedSecret=${result.sharedSecret.length}`
      );
    }
    return result;
  };

  const decapsulate = async (privateKey: Buffer, ciphertext: Buffer) => {
    if (ciphertext.length !== config.ciphertextBytes) {
      throw new BadRequestError({
        message: `Invalid ciphertext length for ${config.opensslName}. Expected ${config.ciphertextBytes} bytes, got ${ciphertext.length}.`
      });
    }
    const sharedSecret = await opensslDecapsulate(privateKey, ciphertext);
    if (sharedSecret.length !== KEM_SHARED_SECRET_BYTES) {
      throw new Error(
        `Unexpected ML-KEM decapsulation output size for ${algorithm}: sharedSecret=${sharedSecret.length}`
      );
    }
    return sharedSecret;
  };

  const wrapKey = async (publicKey: Buffer, plaintext: Buffer): Promise<Buffer<ArrayBuffer>> => {
    if (plaintext.length === 0) {
      throw new BadRequestError({ message: "Plaintext to wrap cannot be empty." });
    }
    if (plaintext.length > MAX_KEM_WRAP_PLAINTEXT_BYTES) {
      throw new BadRequestError({
        message: `Plaintext to wrap cannot exceed ${MAX_KEM_WRAP_PLAINTEXT_BYTES} bytes.`
      });
    }

    const { ciphertext: kemCiphertext, sharedSecret } = await encapsulate(publicKey);
    const header = Buffer.from([KEM_WRAP_VERSION, config.algId]);
    const aad = Buffer.concat([header, kemCiphertext]);
    const kek = deriveWrapKey(algorithm, sharedSecret, kemCiphertext);
    const iv = crypto.randomBytes(KEM_WRAP_IV_BYTES);

    const cipher = crypto.nativeCrypto.createCipheriv(SecretEncryptionAlgo.AES_256_GCM, kek, iv);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return Buffer.from(Buffer.concat([header, kemCiphertext, iv, authTag, encrypted]));
  };

  const unwrapKey = async (privateKey: Buffer, wrappedKey: Buffer): Promise<Buffer<ArrayBuffer>> => {
    const overhead = KEM_WRAP_HEADER_BYTES + config.ciphertextBytes + KEM_WRAP_IV_BYTES + KEM_WRAP_AUTH_TAG_BYTES;
    const minLength = overhead + 1;
    const maxLength = overhead + MAX_KEM_WRAP_PLAINTEXT_BYTES;
    if (wrappedKey.length < minLength || wrappedKey.length > maxLength) {
      throw new KemWrappedKeyInvalidError();
    }

    const version = wrappedKey[0];
    const algId = wrappedKey[1];
    if (version !== KEM_WRAP_VERSION || algId !== config.algId) {
      throw new KemWrappedKeyInvalidError();
    }

    const ctStart = KEM_WRAP_HEADER_BYTES;
    const ctEnd = ctStart + config.ciphertextBytes;
    const ivEnd = ctEnd + KEM_WRAP_IV_BYTES;
    const tagEnd = ivEnd + KEM_WRAP_AUTH_TAG_BYTES;

    const header = wrappedKey.subarray(0, KEM_WRAP_HEADER_BYTES);
    const kemCiphertext = wrappedKey.subarray(ctStart, ctEnd);
    const iv = wrappedKey.subarray(ctEnd, ivEnd);
    const authTag = wrappedKey.subarray(ivEnd, tagEnd);
    const encrypted = wrappedKey.subarray(tagEnd);

    const sharedSecret = await decapsulate(privateKey, kemCiphertext);

    const aad = Buffer.concat([header, kemCiphertext]);
    const kek = deriveWrapKey(algorithm, sharedSecret, kemCiphertext);
    const decipher = crypto.nativeCrypto.createDecipheriv(SecretEncryptionAlgo.AES_256_GCM, kek, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);

    try {
      const plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]);
      return Buffer.from(plaintext);
    } catch (err) {
      throw new KemWrappedKeyInvalidError("The wrapped key could not be unwrapped with this key.", err);
    }
  };

  return {
    generatePrivateKey,
    getPublicKeyFromPrivateKey,
    validatePrivateKey,
    encapsulate,
    decapsulate,
    wrapKey,
    unwrapKey
  };
};
