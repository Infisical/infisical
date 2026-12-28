import { constants, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PrivateKeyInfo } from "@peculiar/asn1-pkcs8";
import { AsnConvert } from "@peculiar/asn1-schema";
import { AlgorithmIdentifier } from "@peculiar/asn1-x509";
import { beforeAll, describe, expect, test } from "vitest";

import { verifyPqcOpenSSLAvailability } from "../pqc-openssl";
import { encodePkcs8, encodeSpki } from "../pqc-utils";
import { COMPOSITE_COMBINATIONS, CompositeClassicalAlgorithm, TCompositeCombination } from "./composite-algorithms";
import {
  compositeSign,
  compositeVerify,
  createCompositeSoftwareSigners,
  deriveCompositePublicKey,
  doesCompositePrivateKeyMatch,
  findCompositeCombinationForSpki,
  generateCompositeKeyPair,
  importCompositePrivateKey,
  splitCompositePublicKeySpki
} from "./composite-fns";

const rfcVectors = JSON.parse(readFileSync(join(__dirname, "fixtures/rfc10073-vectors.json"), "utf8")) as {
  m: string;
  tests: { tcId: string; pk: string; sk: string; s: string }[];
};
const message = Buffer.from(rfcVectors.m, "base64");
const vectors = rfcVectors.tests.map((vector) => ({
  ...vector,
  combination: COMPOSITE_COMBINATIONS[vector.tcId.replace(/^id-/, "") as keyof typeof COMPOSITE_COMBINATIONS]
}));

const isEd25519Supported = (() => {
  try {
    generateKeyPairSync("ed25519");
    return true;
  } catch {
    return false;
  }
})();

const unsupportedHere = ({ classical }: TCompositeCombination) =>
  classical === CompositeClassicalAlgorithm.Ed25519 && !isEd25519Supported;

describe("composite ML-DSA signatures", () => {
  let isOpensslAvailable = false;

  beforeAll(async () => {
    isOpensslAvailable = await verifyPqcOpenSSLAvailability();
  });

  test.for(vectors)(
    "verifies the RFC signature, derives the RFC public key and signs with RFC and generated keys for $tcId",
    async ({ combination, pk, sk, s }, { skip }) => {
      if (!isOpensslAvailable || unsupportedHere(combination)) skip();
      const rawPublicKey = Buffer.from(pk, "base64");
      const rawPrivateKey = Buffer.from(sk, "base64");
      const generated = await generateCompositeKeyPair(combination);
      const signWith = (privateKey: Buffer) =>
        compositeSign(combination, message, createCompositeSoftwareSigners(combination, privateKey));

      expect(await compositeVerify(combination, rawPublicKey, message, Buffer.from(s, "base64"))).toBe(true);
      expect(await deriveCompositePublicKey(combination, rawPrivateKey)).toEqual(rawPublicKey);
      expect(await compositeVerify(combination, rawPublicKey, message, await signWith(rawPrivateKey))).toBe(true);
      expect(
        await compositeVerify(combination, generated.rawPublicKey, message, await signWith(generated.rawPrivateKey))
      ).toBe(true);
    }
  );

  test("rejects a signature whose ML-DSA half or classical half is wrong", async ({ skip }) => {
    if (!isOpensslAvailable) skip();
    const { combination, pk, s } = vectors.find(({ tcId }) => tcId === "id-MLDSA44-ECDSA-P256-SHA256")!;
    const signature = Buffer.from(s, "base64");
    const withFlippedBit = (index: number) => {
      const copy = Buffer.from(signature);
      copy[index] ^= 1; // eslint-disable-line no-bitwise
      return copy;
    };

    expect(await compositeVerify(combination, Buffer.from(pk, "base64"), message, withFlippedBit(0))).toBe(false);
    expect(
      await compositeVerify(combination, Buffer.from(pk, "base64"), message, withFlippedBit(signature.length - 1))
    ).toBe(false);
  });

  test("rejects an RSA3072 composite public key whose RSA half is a 2048-bit key", async ({ skip }) => {
    if (!isOpensslAvailable) skip();
    const { combination, pk, sk } = vectors.find(({ tcId }) => tcId === "id-MLDSA65-RSA3072-PSS-SHA512")!;
    const rsa2048 = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const { signMlDsa } = createCompositeSoftwareSigners(combination, Buffer.from(sk, "base64"));
    const signature = await compositeSign(combination, message, {
      signMlDsa,
      signClassical: async (messageRepresentative) =>
        sign("sha256", messageRepresentative, {
          key: rsa2048.privateKey,
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: 32
        })
    });
    const publicKey = Buffer.concat([
      Buffer.from(pk, "base64").subarray(0, combination.mlDsa.publicKeyLength),
      rsa2048.publicKey.export({ format: "der", type: "pkcs1" })
    ]);

    expect(await compositeVerify(combination, publicKey, message, signature)).toBe(false);
  });

  test("refuses to assemble a signature from an empty component", async ({ skip }) => {
    if (!isOpensslAvailable) skip();
    const { combination, sk } = vectors.find(({ tcId }) => tcId === "id-MLDSA65-ECDSA-P256-SHA512")!;
    const { signMlDsa, signClassical } = createCompositeSoftwareSigners(combination, Buffer.from(sk, "base64"));

    await expect(
      compositeSign(combination, message, { signMlDsa: async () => Buffer.alloc(0), signClassical })
    ).rejects.toThrow("ML-DSA signature of 0 bytes");
    await expect(
      compositeSign(combination, message, { signMlDsa, signClassical: async () => Buffer.alloc(0) })
    ).rejects.toThrow("classical signature of 0 bytes");
  });

  test("matches an imported composite private key only to its own public key", async ({ skip }) => {
    if (!isOpensslAvailable) skip();
    const { combination, pk, sk } = vectors.find(({ tcId }) => tcId === "id-MLDSA87-ECDSA-P384-SHA512")!;
    const publicKeySpki = encodeSpki(combination.oid, Buffer.from(pk, "base64"));
    const otherKey = await generateCompositeKeyPair(combination);

    expect(findCompositeCombinationForSpki(publicKeySpki)).toBe(combination);
    const ownSigners = importCompositePrivateKey(combination, encodePkcs8(combination.oid, Buffer.from(sk, "base64")));
    const otherSigners = importCompositePrivateKey(combination, encodePkcs8(combination.oid, otherKey.rawPrivateKey));
    expect(await doesCompositePrivateKeyMatch(combination, ownSigners!, publicKeySpki)).toBe(true);
    expect(await doesCompositePrivateKeyMatch(combination, otherSigners!, publicKeySpki)).toBe(false);
    expect(
      importCompositePrivateKey(combination, encodePkcs8("1.3.6.1.5.5.7.6.45", Buffer.from(sk, "base64")))
    ).toBeNull();
    expect(() => importCompositePrivateKey(combination, encodePkcs8(combination.oid, Buffer.alloc(32)))).toThrow(
      "too short"
    );
  });

  test("refuses a composite RSA private key whose modulus is not 3072 bits", () => {
    const { combination, sk } = vectors.find(({ tcId }) => tcId === "id-MLDSA65-RSA3072-PSS-SHA512")!;
    const rsa2048Pkcs1 = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
      format: "der",
      type: "pkcs1"
    });
    const rawPrivateKey = Buffer.concat([Buffer.from(sk, "base64").subarray(0, 32), rsa2048Pkcs1]);

    expect(() => importCompositePrivateKey(combination, encodePkcs8(combination.oid, rawPrivateKey))).toThrow(
      "not a 3072-bit key"
    );
  });

  test("refuses an RSA half whose public exponent makes the RSA signature forgeable", () => {
    const { combination, pk } = vectors.find(({ tcId }) => tcId === "id-MLDSA65-RSA3072-PSS-SHA512")!;
    const mlDsaPublicKey = Buffer.from(pk, "base64").subarray(0, combination.mlDsa.publicKeyLength);
    const rsaJwk = generateKeyPairSync("rsa", { modulusLength: 3072 }).publicKey.export({ format: "jwk" });
    const withExponent = (base64UrlExponent: string) =>
      encodeSpki(
        combination.oid,
        Buffer.concat([
          mlDsaPublicKey,
          createPublicKey({
            key: { ...rsaJwk, e: base64UrlExponent },
            format: "jwk"
          }).export({ format: "der", type: "pkcs1" })
        ])
      );

    expect(() => splitCompositePublicKeySpki(combination, withExponent("AQ"))).toThrow(/public exponent/);
    expect(() => splitCompositePublicKeySpki(combination, withExponent("Aw"))).toThrow(/public exponent/);
    expect(() => splitCompositePublicKeySpki(combination, withExponent("AQAB"))).not.toThrow();
  });

  test("refuses an RSA half with bytes after its PKCS#1 structure", () => {
    const { combination, pk } = vectors.find(({ tcId }) => tcId === "id-MLDSA65-RSA3072-PSS-SHA512")!;
    const rawPublicKey = Buffer.from(pk, "base64");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
    const rsaPrivateKey = privateKey.export({ format: "der", type: "pkcs1" });
    const mlDsaSeed = Buffer.alloc(32, 7);

    expect(() =>
      splitCompositePublicKeySpki(
        combination,
        encodeSpki(combination.oid, Buffer.concat([rawPublicKey, Buffer.from([0])]))
      )
    ).toThrow(/trailing data/);
    expect(() =>
      importCompositePrivateKey(
        combination,
        encodePkcs8(combination.oid, Buffer.concat([mlDsaSeed, rsaPrivateKey, Buffer.from([0])]))
      )
    ).toThrow(/trailing data/);
  });

  test("refuses a composite private key with bytes after its classical half or its PKCS#8 structure", ({ skip }) => {
    if (!isEd25519Supported) skip();
    vectors.forEach(({ combination, sk }) => {
      const rawPrivateKey = Buffer.from(sk, "base64");
      const pkcs8 = encodePkcs8(combination.oid, rawPrivateKey);
      expect(importCompositePrivateKey(combination, pkcs8)).not.toBeNull();
      expect(() =>
        importCompositePrivateKey(
          combination,
          encodePkcs8(combination.oid, Buffer.concat([rawPrivateKey, Buffer.from([0])]))
        )
      ).toThrow();
      expect(() => importCompositePrivateKey(combination, Buffer.concat([pkcs8, Buffer.from([0])]))).toThrow(
        /trailing data/
      );
    });
  });

  test("refuses a small-order Ed25519 half, which verifies a forged signature for any message", ({ skip }) => {
    if (!isEd25519Supported) skip();
    const { combination, pk } = vectors.find(({ tcId }) => tcId === "id-MLDSA65-Ed25519-SHA512")!;
    const mlDsaPublicKey = Buffer.from(pk, "base64").subarray(0, combination.mlDsa.publicKeyLength);
    const withEd25519 = (hex: string) =>
      encodeSpki(combination.oid, Buffer.concat([mlDsaPublicKey, Buffer.from(hex, "hex")]));

    [
      "0100000000000000000000000000000000000000000000000000000000000000",
      "0100000000000000000000000000000000000000000000000000000000000080",
      "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
      "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05"
    ].forEach((hex) =>
      expect(() => splitCompositePublicKeySpki(combination, withEd25519(hex))).toThrow(/not a valid Ed25519/)
    );
    expect(() =>
      splitCompositePublicKeySpki(combination, encodeSpki(combination.oid, Buffer.from(pk, "base64")))
    ).not.toThrow();
  });

  test("refuses a composite public key that is too short or has a truncated classical half", () => {
    const { combination, pk } = vectors.find(({ tcId }) => tcId === "id-MLDSA65-ECDSA-P256-SHA512")!;
    const rawPublicKey = Buffer.from(pk, "base64");

    expect(() =>
      splitCompositePublicKeySpki(combination, encodeSpki(combination.oid, rawPublicKey.subarray(0, 10)))
    ).toThrow(/too short/);
    expect(() =>
      splitCompositePublicKeySpki(combination, encodeSpki(combination.oid, rawPublicKey.subarray(0, -5)))
    ).toThrow(/uncompressed point/);
    expect(() => splitCompositePublicKeySpki(combination, encodeSpki(combination.oid, rawPublicKey))).not.toThrow();
  });

  test("refuses a composite PKCS#8 private key whose algorithm identifier carries parameters", () => {
    const { combination, sk } = vectors.find(({ tcId }) => tcId === "id-MLDSA65-ECDSA-P256-SHA512")!;
    const pkcs8 = encodePkcs8(combination.oid, Buffer.from(sk, "base64"));
    const parsed = AsnConvert.parse(pkcs8, PrivateKeyInfo);
    parsed.privateKeyAlgorithm = new AlgorithmIdentifier({
      algorithm: combination.oid,
      parameters: new Uint8Array([0x05, 0x00]).buffer
    });

    expect(() => importCompositePrivateKey(combination, Buffer.from(AsnConvert.serialize(parsed)))).toThrow(
      "parameters"
    );
  });
});
