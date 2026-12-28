import { ECPrivateKey } from "@peculiar/asn1-ecc";
import { PrivateKeyInfo } from "@peculiar/asn1-pkcs8";
import { AsnConvert } from "@peculiar/asn1-schema";
import type { KeyObject } from "crypto";
import { promisify } from "util";

import { crypto } from "@app/lib/crypto/cryptography";

import { opensslDerivePublicKey, opensslSign, opensslVerify } from "../pqc-openssl";
import { encodePkcs8, encodeSpki, extractRawKeyFromSpki, resolveSpkiPqcAlgorithm } from "../pqc-utils";
import {
  COMPOSITE_COMBINATIONS,
  CompositeClassicalAlgorithm,
  isCompositeAlgorithm,
  TCompositeCombination
} from "./composite-algorithms";

const MESSAGE_PREFIX = Buffer.from("CompositeAlgorithmSignatures2025", "ascii");
const EMPTY_CONTEXT_LENGTH = Buffer.from([0]);
const ML_DSA_SEED_LENGTH = 32;
const ML_DSA_SEED_TAG = Buffer.from([0x80, ML_DSA_SEED_LENGTH]);
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const RSA_PSS_SALT_LENGTH = 32;
const RSA_PUBLIC_EXPONENT = 65537;
const ED25519_PUBLIC_KEY_LENGTH = 32;
const ED25519_PRIVATE_KEY_LENGTH = 32;
const ED25519_SMALL_ORDER_POINTS = new Set(
  [
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0100000000000000000000000000000000000000000000000000000000000000",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"
  ].flatMap((point) => [point, `${point.slice(0, 62)}${(parseInt(point.slice(62), 16) + 0x80).toString(16)}`])
);

type TClassicalKeyOps = {
  generate: () => Promise<KeyObject>;
  exportPrivateKey: (key: KeyObject) => Buffer;
  importPrivateKey: (raw: Buffer) => KeyObject;
  importPublicKey: (raw: Buffer) => KeyObject;
  sign: (key: KeyObject, data: Buffer) => Buffer;
  verify: (key: KeyObject, data: Buffer, signature: Buffer) => boolean;
};

const ecdsaKeyOps = (curve: "P-256" | "P-384", hash: "sha256" | "sha384"): TClassicalKeyOps => {
  const coordinateLength = curve === "P-256" ? 32 : 48;
  return {
    generate: async () =>
      (await promisify(crypto.nativeCrypto.generateKeyPair)("ec", { namedCurve: curve })).privateKey,
    exportPrivateKey: (key) => {
      const ecPrivateKey = AsnConvert.parse(key.export({ format: "der", type: "sec1" }), ECPrivateKey);
      ecPrivateKey.publicKey = undefined;
      return Buffer.from(AsnConvert.serialize(ecPrivateKey));
    },
    importPrivateKey: (raw) => {
      if (!Buffer.from(AsnConvert.serialize(AsnConvert.parse(raw, ECPrivateKey))).equals(raw)) {
        throw new Error(`The ${curve} half of the composite key has trailing data after its SEC1 structure`);
      }
      return crypto.nativeCrypto.createPrivateKey({ key: raw, format: "der", type: "sec1" });
    },
    importPublicKey: (raw) => {
      if (raw.length !== 1 + 2 * coordinateLength || raw[0] !== 0x04) {
        throw new Error(`The ${curve} half of the composite public key is not an uncompressed point`);
      }
      return crypto.nativeCrypto.createPublicKey({
        key: {
          kty: "EC",
          crv: curve,
          x: raw.subarray(1, 1 + coordinateLength).toString("base64url"),
          y: raw.subarray(1 + coordinateLength).toString("base64url")
        },
        format: "jwk"
      });
    },
    sign: (key, data) => crypto.nativeCrypto.sign(hash, data, { key, dsaEncoding: "der" }),
    verify: (key, data, signature) => crypto.nativeCrypto.verify(hash, data, { key, dsaEncoding: "der" }, signature)
  };
};

const rsaPssKeyOps = (modulusLength: number): TClassicalKeyOps => {
  const pssOptions = () => ({
    padding: crypto.nativeCrypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: RSA_PSS_SALT_LENGTH
  });
  const assertRsaParameters = (key: KeyObject, raw: Buffer) => {
    if (!key.export({ format: "der", type: "pkcs1" }).equals(raw)) {
      throw new Error("The RSA half of the composite key has trailing data after its PKCS#1 structure");
    }
    if (key.asymmetricKeyDetails?.modulusLength !== modulusLength) {
      throw new Error(`The RSA half of the composite key is not a ${modulusLength}-bit key`);
    }
    const publicExponent = key.asymmetricKeyDetails?.publicExponent;
    if (publicExponent === undefined || publicExponent < BigInt(RSA_PUBLIC_EXPONENT) || publicExponent % 2n === 0n) {
      throw new Error(
        `The RSA half of the composite key must use an odd public exponent of at least ${RSA_PUBLIC_EXPONENT}`
      );
    }
    return key;
  };
  return {
    generate: async () =>
      (
        await promisify(crypto.nativeCrypto.generateKeyPair)("rsa", {
          modulusLength,
          publicExponent: RSA_PUBLIC_EXPONENT
        })
      ).privateKey,
    exportPrivateKey: (key) => key.export({ format: "der", type: "pkcs1" }),
    importPrivateKey: (raw) =>
      assertRsaParameters(crypto.nativeCrypto.createPrivateKey({ key: raw, format: "der", type: "pkcs1" }), raw),
    importPublicKey: (raw) =>
      assertRsaParameters(crypto.nativeCrypto.createPublicKey({ key: raw, format: "der", type: "pkcs1" }), raw),
    sign: (key, data) => crypto.nativeCrypto.sign("sha256", data, { key, ...pssOptions() }),
    verify: (key, data, signature) => crypto.nativeCrypto.verify("sha256", data, { key, ...pssOptions() }, signature)
  };
};

const ed25519KeyOps: TClassicalKeyOps = {
  generate: async () => (await promisify(crypto.nativeCrypto.generateKeyPair)("ed25519")).privateKey,
  exportPrivateKey: (key) => Buffer.from(key.export({ format: "jwk" }).d ?? "", "base64url"),
  importPrivateKey: (raw) => {
    if (raw.length !== ED25519_PRIVATE_KEY_LENGTH) {
      throw new Error("The Ed25519 half of the composite private key is not a 32-byte seed");
    }
    return crypto.nativeCrypto.createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, raw]),
      format: "der",
      type: "pkcs8"
    });
  },
  importPublicKey: (raw) => {
    if (raw.length !== ED25519_PUBLIC_KEY_LENGTH || ED25519_SMALL_ORDER_POINTS.has(raw.toString("hex"))) {
      throw new Error("The Ed25519 half of the composite public key is not a valid Ed25519 public key");
    }
    return crypto.nativeCrypto.createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") },
      format: "jwk"
    });
  },
  sign: (key, data) => crypto.nativeCrypto.sign(null, data, key),
  verify: (key, data, signature) => crypto.nativeCrypto.verify(null, data, key, signature)
};

const CLASSICAL_KEY_OPS: Record<CompositeClassicalAlgorithm, TClassicalKeyOps> = {
  [CompositeClassicalAlgorithm.EcdsaP256]: ecdsaKeyOps("P-256", "sha256"),
  [CompositeClassicalAlgorithm.EcdsaP384]: ecdsaKeyOps("P-384", "sha384"),
  [CompositeClassicalAlgorithm.Rsa3072Pss]: rsaPssKeyOps(3072),
  [CompositeClassicalAlgorithm.Ed25519]: ed25519KeyOps
};

export type TCompositeComponentSigners = {
  signMlDsa: (messageRepresentative: Buffer, context: string) => Promise<Buffer>;
  signClassical: (messageRepresentative: Buffer) => Promise<Buffer>;
};

const encodeMlDsaSeedPkcs8 = (combination: TCompositeCombination, seed: Buffer) =>
  encodePkcs8(combination.mlDsa.oid, Buffer.concat([ML_DSA_SEED_TAG, seed]));

const deriveMlDsaPublicKey = async (combination: TCompositeCombination, seed: Buffer) =>
  extractRawKeyFromSpki(await opensslDerivePublicKey(encodeMlDsaSeedPkcs8(combination, seed)));

const exportClassicalPublicKey = (privateKey: KeyObject) =>
  extractRawKeyFromSpki(crypto.nativeCrypto.createPublicKey(privateKey).export({ format: "der", type: "spki" }));

const buildMessageRepresentative = (combination: TCompositeCombination, message: Buffer) =>
  Buffer.concat([
    MESSAGE_PREFIX,
    Buffer.from(combination.label, "ascii"),
    EMPTY_CONTEXT_LENGTH,
    crypto.nativeCrypto.createHash(combination.preHash).update(message).digest()
  ]);

export const compositeSign = async (
  combination: TCompositeCombination,
  message: Buffer,
  { signMlDsa, signClassical }: TCompositeComponentSigners
) => {
  const messageRepresentative = buildMessageRepresentative(combination, message);
  const [mlDsaSignature, classicalSignature] = await Promise.all([
    signMlDsa(messageRepresentative, combination.label),
    signClassical(messageRepresentative)
  ]);
  if (mlDsaSignature.length !== combination.mlDsa.signatureLength || classicalSignature.length === 0) {
    throw new Error(
      `Composite ${combination.label} signing returned an ML-DSA signature of ${mlDsaSignature.length} bytes (expected ${combination.mlDsa.signatureLength}) and a classical signature of ${classicalSignature.length} bytes`
    );
  }
  return Buffer.concat([mlDsaSignature, classicalSignature]);
};

export const createCompositeSoftwareSigners = (
  combination: TCompositeCombination,
  rawPrivateKey: Buffer
): TCompositeComponentSigners => {
  const ops = CLASSICAL_KEY_OPS[combination.classical];
  const mlDsaPkcs8 = encodeMlDsaSeedPkcs8(combination, rawPrivateKey.subarray(0, ML_DSA_SEED_LENGTH));
  const classicalKey = ops.importPrivateKey(rawPrivateKey.subarray(ML_DSA_SEED_LENGTH));
  return {
    signMlDsa: (messageRepresentative, context) => opensslSign(mlDsaPkcs8, messageRepresentative, context),
    signClassical: async (messageRepresentative) => ops.sign(classicalKey, messageRepresentative)
  };
};

export const compositeVerify = async (
  combination: TCompositeCombination,
  rawPublicKey: Buffer,
  message: Buffer,
  signature: Buffer
) => {
  const { publicKeyLength, signatureLength } = combination.mlDsa;
  if (rawPublicKey.length <= publicKeyLength || signature.length <= signatureLength) return false;

  const messageRepresentative = buildMessageRepresentative(combination, message);
  const ops = CLASSICAL_KEY_OPS[combination.classical];
  try {
    const classicalKey = ops.importPublicKey(rawPublicKey.subarray(publicKeyLength));
    if (!ops.verify(classicalKey, messageRepresentative, signature.subarray(signatureLength))) return false;
  } catch {
    return false;
  }

  return opensslVerify(
    encodeSpki(combination.mlDsa.oid, rawPublicKey.subarray(0, publicKeyLength)),
    signature.subarray(0, signatureLength),
    messageRepresentative,
    combination.label
  );
};

export const generateCompositeKeyPair = async (combination: TCompositeCombination) => {
  const seed = crypto.randomBytes(ML_DSA_SEED_LENGTH);
  const ops = CLASSICAL_KEY_OPS[combination.classical];
  const [mlDsaPublicKey, classicalPrivateKey] = await Promise.all([
    deriveMlDsaPublicKey(combination, seed),
    ops.generate()
  ]);
  return {
    rawPublicKey: Buffer.concat([mlDsaPublicKey, exportClassicalPublicKey(classicalPrivateKey)]),
    rawPrivateKey: Buffer.concat([seed, ops.exportPrivateKey(classicalPrivateKey)])
  };
};

export const deriveCompositePublicKey = async (combination: TCompositeCombination, rawPrivateKey: Buffer) => {
  const classicalPrivateKey = CLASSICAL_KEY_OPS[combination.classical].importPrivateKey(
    rawPrivateKey.subarray(ML_DSA_SEED_LENGTH)
  );
  const mlDsaPublicKey = await deriveMlDsaPublicKey(combination, rawPrivateKey.subarray(0, ML_DSA_SEED_LENGTH));
  return Buffer.concat([mlDsaPublicKey, exportClassicalPublicKey(classicalPrivateKey)]);
};

export const buildCompositePublicKeySpki = (
  combination: TCompositeCombination,
  mlDsaPublicKeySpki: Buffer,
  classicalPublicKeySpki: Buffer
) =>
  encodeSpki(
    combination.oid,
    Buffer.concat([extractRawKeyFromSpki(mlDsaPublicKeySpki), extractRawKeyFromSpki(classicalPublicKeySpki)])
  );

export const splitCompositePublicKeySpki = (combination: TCompositeCombination, publicKeySpki: Buffer) => {
  const rawPublicKey = extractRawKeyFromSpki(publicKeySpki);
  if (rawPublicKey.length <= combination.mlDsa.publicKeyLength) {
    throw new Error(`The composite public key is too short for ${combination.algorithm}`);
  }
  const mlDsaPublicKey = rawPublicKey.subarray(0, combination.mlDsa.publicKeyLength);
  const classicalPublicKey = CLASSICAL_KEY_OPS[combination.classical].importPublicKey(
    rawPublicKey.subarray(combination.mlDsa.publicKeyLength)
  );
  return {
    mlDsaPublicKey,
    mlDsaPublicKeySpki: encodeSpki(combination.mlDsa.oid, mlDsaPublicKey),
    classicalPublicKeySpki: classicalPublicKey.export({ format: "der", type: "spki" })
  };
};

export const findCompositeCombinationForSpki = (publicKeySpki: Buffer) => {
  const algorithmName = resolveSpkiPqcAlgorithm(new Uint8Array(publicKeySpki));
  return isCompositeAlgorithm(algorithmName) ? COMPOSITE_COMBINATIONS[algorithmName] : undefined;
};

export const importCompositePrivateKey = (combination: TCompositeCombination, privateKeyPkcs8: Buffer) => {
  const privateKeyInfo = AsnConvert.parse(privateKeyPkcs8, PrivateKeyInfo);
  const { privateKeyAlgorithm, privateKey } = privateKeyInfo;
  if (privateKeyAlgorithm.algorithm !== combination.oid) return null;
  if (!Buffer.from(AsnConvert.serialize(privateKeyInfo)).equals(privateKeyPkcs8)) {
    throw new Error(
      `The composite private key for ${combination.algorithm} has trailing data after its PKCS#8 structure`
    );
  }
  if (privateKeyAlgorithm.parameters !== undefined) {
    throw new Error(`Composite private key for ${combination.algorithm} must not include algorithm parameters`);
  }
  const rawPrivateKey = Buffer.from(privateKey.buffer);
  if (rawPrivateKey.length <= ML_DSA_SEED_LENGTH) {
    throw new Error(`The composite private key is too short for ${combination.algorithm}`);
  }
  return createCompositeSoftwareSigners(combination, rawPrivateKey);
};

export const doesCompositePrivateKeyMatch = async (
  combination: TCompositeCombination,
  signers: TCompositeComponentSigners,
  publicKeySpki: Buffer
) => {
  const challenge = crypto.randomBytes(32);
  const signature = await compositeSign(combination, challenge, signers);
  return compositeVerify(combination, extractRawKeyFromSpki(publicKeySpki), challenge, signature);
};
