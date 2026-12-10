import { PrivateKeyInfo } from "@peculiar/asn1-pkcs8";
// eslint-disable-next-line import/no-extraneous-dependencies -- transitive dep of @peculiar/x509
import { AsnConvert, OctetString } from "@peculiar/asn1-schema";
// eslint-disable-next-line import/no-extraneous-dependencies -- transitive dep of @peculiar/x509
import { SubjectPublicKeyInfo } from "@peculiar/asn1-x509";

import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import {
  COMPOSITE_COMBINATIONS,
  compositeSign,
  compositeVerify,
  createCompositeSoftwareSigners,
  deriveCompositePublicKey,
  generateCompositeKeyPair,
  isCompositeAlgorithm,
  ML_DSA_PROFILES
} from "./composite";
import { opensslDerivePublicKey, opensslGenpkey, opensslSign, opensslVerify } from "./pqc-openssl";
import {
  encodePkcs8,
  encodeSpki,
  extractRawKeyFromSpki,
  isPqcAlgorithm,
  pqcNameToOid,
  pqcOidToName
} from "./pqc-utils";

const extractRawKeyFromPkcs8 = (der: Buffer): Buffer => {
  const parsed = AsnConvert.parse(der, PrivateKeyInfo);
  const raw = Buffer.from(parsed.privateKey.buffer);
  // Handle keys stored with double OCTET STRING wrapping (legacy encoding).
  // Guarded with try/catch because a raw key can naturally start with 0x04.
  if (raw[0] === 0x04) {
    try {
      const inner = Buffer.from(AsnConvert.parse(raw, OctetString).buffer);
      if (inner.length < raw.length) {
        return inner;
      }
    } catch {
      // Not actually double-wrapped — use raw bytes directly
    }
  }
  return raw;
};

const getOidFromSpki = (der: Buffer): string => {
  try {
    return AsnConvert.parse(der, SubjectPublicKeyInfo).algorithm.algorithm;
  } catch {
    return "";
  }
};

const checkSpkiForPqcOid = (der: Buffer): boolean => {
  return pqcOidToName(getOidFromSpki(der)) !== null;
};

const OID_TO_WEBCRYPTO: Record<string, Algorithm | RsaHashedImportParams | EcKeyImportParams> = {
  "1.2.840.113549.1.1.1": { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as RsaHashedImportParams,
  "1.2.840.10045.3.1.7": { name: "ECDSA", namedCurve: "P-256" } as EcKeyImportParams,
  "1.3.132.0.34": { name: "ECDSA", namedCurve: "P-384" } as EcKeyImportParams,
  "1.3.132.0.35": { name: "ECDSA", namedCurve: "P-521" } as EcKeyImportParams
};

const detectAlgorithmFromSpki = (der: Buffer): Algorithm | RsaHashedImportParams | EcKeyImportParams => {
  return (
    OID_TO_WEBCRYPTO[getOidFromSpki(der)] || ({ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as RsaHashedImportParams)
  );
};

class PqcCryptoKey implements CryptoKey {
  public readonly algorithm: KeyAlgorithm;

  public readonly extractable: boolean;

  public readonly type: KeyType;

  public readonly usages: KeyUsage[];

  // DER-encoded key bytes (PKCS#8 for private, SPKI for public)
  public readonly derKey: Buffer;

  constructor(
    public readonly rawKey: Uint8Array,
    algorithmName: string,
    keyType: KeyType,
    usages: KeyUsage[],
    derKey?: Buffer
  ) {
    this.algorithm = { name: algorithmName };
    this.extractable = true;
    this.type = keyType;
    this.usages = usages;

    if (derKey) {
      this.derKey = derKey;
    } else {
      const oid = pqcNameToOid(algorithmName);
      if (!oid) throw new Error(`Unknown PQC OID for ${algorithmName}`);
      this.derKey = keyType === "private" ? encodePkcs8(oid, rawKey) : encodeSpki(oid, rawKey);
    }
  }
}

const isPqcCryptoKey = (key: CryptoKey): key is PqcCryptoKey => {
  return key instanceof PqcCryptoKey;
};

const detectPqcVariantFromDer = (der: Buffer): string | null => {
  try {
    let oid: string;
    try {
      oid = AsnConvert.parse(der, SubjectPublicKeyInfo).algorithm.algorithm;
    } catch {
      oid = AsnConvert.parse(der, PrivateKeyInfo).privateKeyAlgorithm.algorithm;
    }
    return pqcOidToName(oid);
  } catch {
    return null;
  }
};

const ML_DSA_PUBLIC_KEY_SIZES: Record<number, string> = Object.fromEntries(
  ML_DSA_PROFILES.map(({ publicKeyLength, algorithm }) => [publicKeyLength, algorithm])
);

const ML_DSA_PRIVATE_KEY_SIZES: Record<number, string> = {
  2560: CertKeyAlgorithm.ML_DSA_44,
  4032: CertKeyAlgorithm.ML_DSA_65,
  4896: CertKeyAlgorithm.ML_DSA_87
};

// ML-DSA only fallback; SLH-DSA SHA2/SHAKE share key sizes so OID detection is preferred
const detectPqcVariantFromKeySize = (byteLength: number, keyType: "public" | "private"): string | null => {
  return (keyType === "public" ? ML_DSA_PUBLIC_KEY_SIZES : ML_DSA_PRIVATE_KEY_SIZES)[byteLength] || null;
};

const toUint8Array = (data: BufferSource): Uint8Array => {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const resolveAlgName = (algorithm: any): string =>
  // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
  typeof algorithm === "string" ? algorithm : (algorithm.name as string);

const pqcGenerateKey = async (algName: string): Promise<CryptoKeyPair> => {
  if (isCompositeAlgorithm(algName)) {
    const { rawPublicKey, rawPrivateKey } = await generateCompositeKeyPair(COMPOSITE_COMBINATIONS[algName]);
    return {
      publicKey: new PqcCryptoKey(rawPublicKey, algName, "public", ["verify"]),
      privateKey: new PqcCryptoKey(rawPrivateKey, algName, "private", ["sign"])
    } as CryptoKeyPair;
  }

  const privateDer = await opensslGenpkey(algName);
  const rawPrivateKey = extractRawKeyFromPkcs8(privateDer);

  const publicDer = await opensslDerivePublicKey(privateDer);
  const rawPublicKey = extractRawKeyFromSpki(publicDer);

  return {
    publicKey: new PqcCryptoKey(rawPublicKey, algName, "public", ["verify"], publicDer),
    privateKey: new PqcCryptoKey(rawPrivateKey, algName, "private", ["sign"], privateDer)
  } as CryptoKeyPair;
};

const pqcSign = async (key: PqcCryptoKey, data: BufferSource): Promise<ArrayBuffer> => {
  const algName = key.algorithm.name;
  const sig = isCompositeAlgorithm(algName)
    ? await compositeSign(
        COMPOSITE_COMBINATIONS[algName],
        Buffer.from(toUint8Array(data)),
        createCompositeSoftwareSigners(COMPOSITE_COMBINATIONS[algName], Buffer.from(key.rawKey))
      )
    : await opensslSign(key.derKey, Buffer.from(toUint8Array(data)));
  return sig.buffer.slice(sig.byteOffset, sig.byteOffset + sig.byteLength);
};

const pqcVerify = async (key: PqcCryptoKey, signature: BufferSource, data: BufferSource): Promise<boolean> => {
  const algName = key.algorithm.name;
  if (isCompositeAlgorithm(algName)) {
    return compositeVerify(
      COMPOSITE_COMBINATIONS[algName],
      Buffer.from(key.rawKey),
      Buffer.from(toUint8Array(data)),
      Buffer.from(toUint8Array(signature))
    );
  }
  return opensslVerify(key.derKey, Buffer.from(toUint8Array(signature)), Buffer.from(toUint8Array(data)));
};

const pqcImportKey = (
  format: KeyFormat,
  keyData: BufferSource,
  algName: string,
  keyUsages: KeyUsage[]
): PqcCryptoKey => {
  const derBuf = Buffer.from(keyData as ArrayBuffer);

  if (format === "pkcs8") {
    const detectedAlg = detectPqcVariantFromDer(derBuf);
    if (isCompositeAlgorithm(detectedAlg)) {
      const rawCompositeKey = Buffer.from(AsnConvert.parse(derBuf, PrivateKeyInfo).privateKey.buffer);
      return new PqcCryptoKey(rawCompositeKey, detectedAlg, "private", keyUsages, derBuf);
    }
    const rawKey = extractRawKeyFromPkcs8(derBuf);
    const actualAlg = detectedAlg || detectPqcVariantFromKeySize(rawKey.length, "private") || algName;
    return new PqcCryptoKey(rawKey, actualAlg, "private", keyUsages, derBuf);
  }

  if (format === "spki") {
    const rawKey = extractRawKeyFromSpki(derBuf);
    const actualAlg =
      detectPqcVariantFromDer(derBuf) || detectPqcVariantFromKeySize(rawKey.length, "public") || algName;
    return new PqcCryptoKey(rawKey, actualAlg, "public", keyUsages, derBuf);
  }

  throw new Error(`Unsupported PQC import format: ${format}`);
};

// Proxy that intercepts PQC operations and delegates classical ones to native WebCrypto.
// Parameters typed as `unknown` because @peculiar/asn1-x509 AlgorithmIdentifier !== DOM AlgorithmIdentifier.
export const createPqcCrypto = (): Crypto => {
  const defaultSubtle = globalThis.crypto.subtle;

  const subtle = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async generateKey(algorithm: unknown, extractable: boolean, keyUsages: KeyUsage[]): Promise<any> {
      const algName = resolveAlgName(algorithm);
      if (isPqcAlgorithm(algName)) return pqcGenerateKey(algName);
      return defaultSubtle.generateKey(algorithm as RsaHashedKeyGenParams, extractable, keyUsages);
    },

    async sign(algorithm: unknown, key: CryptoKey, data: BufferSource) {
      if (isPqcCryptoKey(key)) return pqcSign(key, data);
      const algName = resolveAlgName(algorithm);
      const effectiveAlg = isPqcAlgorithm(algName) ? key.algorithm : (algorithm as Algorithm);
      return defaultSubtle.sign(effectiveAlg, key, data);
    },

    async verify(algorithm: unknown, key: CryptoKey, signature: BufferSource, data: BufferSource) {
      const algName = resolveAlgName(algorithm);
      if (isPqcCryptoKey(key)) return algName === key.algorithm.name && pqcVerify(key, signature, data);
      if (isPqcAlgorithm(algName)) return false;
      return defaultSubtle.verify(algorithm as Algorithm, key, signature, data);
    },

    async importKey(
      format: "pkcs8" | "spki" | "raw" | "jwk",
      keyData: BufferSource | JsonWebKey,
      algorithm: unknown,
      extractable: boolean,
      keyUsages: KeyUsage[]
    ) {
      const algName = resolveAlgName(algorithm);

      if (isPqcAlgorithm(algName)) {
        if (format === "spki" && !checkSpkiForPqcOid(Buffer.from(keyData as ArrayBuffer))) {
          const realAlg = detectAlgorithmFromSpki(Buffer.from(keyData as ArrayBuffer));
          return defaultSubtle.importKey(format, keyData as ArrayBuffer, realAlg, extractable, keyUsages);
        }
        return pqcImportKey(format, keyData as BufferSource, algName, keyUsages);
      }

      return defaultSubtle.importKey(
        format as "pkcs8",
        keyData as ArrayBuffer,
        algorithm as RsaHashedImportParams,
        extractable,
        keyUsages
      );
    },

    async exportKey(format: "pkcs8" | "spki" | "raw" | "jwk", key: CryptoKey) {
      if (isPqcCryptoKey(key)) {
        if (format === "pkcs8" && key.type === "private") {
          return key.derKey.buffer.slice(key.derKey.byteOffset, key.derKey.byteOffset + key.derKey.byteLength);
        }
        if (format === "spki" && key.type === "public") {
          return key.derKey.buffer.slice(key.derKey.byteOffset, key.derKey.byteOffset + key.derKey.byteLength);
        }
        throw new Error(`Unsupported PQC export: format=${format}, keyType=${key.type}`);
      }

      return defaultSubtle.exportKey(format, key);
    },

    async digest(algorithm: unknown, data: BufferSource) {
      return defaultSubtle.digest(algorithm as Algorithm, data);
    },

    async encrypt(algorithm: unknown, key: CryptoKey, data: BufferSource) {
      return defaultSubtle.encrypt(algorithm as AesGcmParams, key, data);
    },

    async decrypt(algorithm: unknown, key: CryptoKey, data: BufferSource) {
      return defaultSubtle.decrypt(algorithm as AesGcmParams, key, data);
    },

    async deriveBits(algorithm: unknown, baseKey: CryptoKey, length: number) {
      return defaultSubtle.deriveBits(algorithm as EcdhKeyDeriveParams, baseKey, length);
    },

    async deriveKey(
      algorithm: unknown,
      baseKey: CryptoKey,
      derivedKeyType: unknown,
      extractable: boolean,
      keyUsages: KeyUsage[]
    ) {
      return defaultSubtle.deriveKey(
        algorithm as EcdhKeyDeriveParams,
        baseKey,
        derivedKeyType as AesDerivedKeyParams,
        extractable,
        keyUsages
      );
    },

    async wrapKey(format: KeyFormat, key: CryptoKey, wrappingKey: CryptoKey, wrapAlgorithm: unknown) {
      return defaultSubtle.wrapKey(format, key, wrappingKey, wrapAlgorithm as RsaOaepParams);
    },

    async unwrapKey(
      format: KeyFormat,
      wrappedKey: BufferSource,
      unwrappingKey: CryptoKey,
      unwrapAlgorithm: unknown,
      unwrappedKeyAlgorithm: unknown,
      extractable: boolean,
      keyUsages: KeyUsage[]
    ) {
      return defaultSubtle.unwrapKey(
        format,
        wrappedKey,
        unwrappingKey,
        unwrapAlgorithm as RsaOaepParams,
        unwrappedKeyAlgorithm as RsaHashedImportParams,
        extractable,
        keyUsages
      );
    }
  };

  return {
    subtle: subtle as unknown as SubtleCrypto,
    getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
    randomUUID: globalThis.crypto.randomUUID.bind(globalThis.crypto)
  } as Crypto;
};

const derivePublicKeyFromSecret = async (
  algName: string,
  secretKey: Uint8Array
): Promise<{ raw: Uint8Array; spkiDer: Buffer<ArrayBuffer> }> => {
  const oid = pqcNameToOid(algName);
  if (!oid) throw new Error(`Unknown PQC algorithm: ${algName}`);

  if (isCompositeAlgorithm(algName)) {
    const raw = await deriveCompositePublicKey(COMPOSITE_COMBINATIONS[algName], Buffer.from(secretKey));
    return { raw, spkiDer: encodeSpki(oid, raw) };
  }

  const pkcs8Der = encodePkcs8(oid, secretKey);
  const spkiDer = await opensslDerivePublicKey(pkcs8Der);
  const raw = extractRawKeyFromSpki(spkiDer);
  return { raw, spkiDer };
};

export { derivePublicKeyFromSecret, detectPqcVariantFromDer, isPqcCryptoKey, PqcCryptoKey };
