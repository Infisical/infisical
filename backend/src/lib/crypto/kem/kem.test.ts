import nodeCrypto from "node:crypto";

import { PrivateKeyInfo } from "@peculiar/asn1-pkcs8";
import { AsnConvert, OctetString } from "@peculiar/asn1-schema";
import { beforeAll, describe, expect, it } from "vitest";

import { verifyPqcOpenSSLAvailability } from "@app/lib/crypto/pqc/pqc-openssl";
import { BadRequestError } from "@app/lib/errors";

import {
  isKemAlgorithm,
  KemAlgorithm,
  KemPrivateKeyInvalidError,
  kemService,
  KemWrappedKeyInvalidError,
  MAX_KEM_WRAP_PLAINTEXT_BYTES
} from "./index";

const encodeDerTlv = (tag: number, value: Buffer): Buffer => {
  const len = value.length;
  if (len < 128) return Buffer.concat([Buffer.from([tag, len]), value]);
  if (len < 256) return Buffer.concat([Buffer.from([tag, 0x81, len]), value]);
  return Buffer.concat([Buffer.from([tag, 0x82, Math.floor(len / 256), len % 256]), value]);
};

const extractSpkiPublicKeyBytes = (spkiDer: Buffer): Buffer => {
  const bitStringIdx = spkiDer.indexOf(Buffer.from([0x03, 0x82]));
  if (bitStringIdx < 0) throw new Error("Unexpected SPKI structure");
  const len = spkiDer[bitStringIdx + 2] * 256 + spkiDer[bitStringIdx + 3];
  return spkiDer.subarray(bitStringIdx + 5, bitStringIdx + 4 + len);
};

describe("ML-KEM Crypto Service", () => {
  let pqcAvailable = false;

  beforeAll(async () => {
    pqcAvailable = await verifyPqcOpenSSLAvailability();
  });

  it("identifies valid and invalid KEM algorithms", () => {
    expect(isKemAlgorithm(KemAlgorithm.ML_KEM_512)).toBe(true);
    expect(isKemAlgorithm(KemAlgorithm.ML_KEM_768)).toBe(true);
    expect(isKemAlgorithm(KemAlgorithm.ML_KEM_1024)).toBe(true);
    expect(isKemAlgorithm("ML_DSA_44")).toBe(false);
    expect(isKemAlgorithm("aes-256-gcm")).toBe(false);
  });

  it("rejects non-DER or non-KEM private key bytes", async () => {
    await expect(kemService(KemAlgorithm.ML_KEM_768).validatePrivateKey(Buffer.from("not-der"))).rejects.toThrow(
      KemPrivateKeyInvalidError
    );
  });

  describe.each([
    [KemAlgorithm.ML_KEM_512, 1, 768, 1632],
    [KemAlgorithm.ML_KEM_768, 2, 1088, 2400],
    [KemAlgorithm.ML_KEM_1024, 3, 1568, 3168]
  ] as const)("%s", (algorithm, expectedAlgId, expectedCiphertextBytes, expectedExpandedKeyBytes) => {
    it("generates a key pair, validates strict PKCS#8 v1/v2 DER and seed/expanded consistency, and round-trips encapsulate/decapsulate", async ({
      skip
    }) => {
      if (!pqcAvailable) skip();

      const service = kemService(algorithm);
      const privateKey = await service.generatePrivateKey();
      const otherPrivateKey = await service.generatePrivateKey();
      const publicKey = await service.getPublicKeyFromPrivateKey(privateKey);
      const otherPublicKey = await service.getPublicKeyFromPrivateKey(otherPrivateKey);

      await expect(service.validatePrivateKey(privateKey)).resolves.toBeUndefined();

      const withTrailingByte = Buffer.concat([privateKey, Buffer.from([0x00])]);
      await expect(service.validatePrivateKey(withTrailingByte)).rejects.toThrow(KemPrivateKeyInvalidError);

      const parsed = AsnConvert.parse(privateKey, PrivateKeyInfo);
      const otherParsed = AsnConvert.parse(otherPrivateKey, PrivateKeyInfo);
      const innerA = Buffer.from(parsed.privateKey.buffer);
      const innerB = Buffer.from(otherParsed.privateKey.buffer);
      const wrapInner = (innerKey: Buffer) =>
        Buffer.from(
          AsnConvert.serialize(
            new PrivateKeyInfo({
              version: parsed.version,
              privateKeyAlgorithm: parsed.privateKeyAlgorithm,
              privateKey: new OctetString(innerKey)
            })
          )
        );
      const extractBothParts = (inner: Buffer) => {
        expect(inner[0]).toBe(0x30);
        const seqContentStart = inner[1] >= 0x80 ? 2 + (inner[1] - 0x80) : 2;
        expect(inner[seqContentStart]).toBe(0x04);
        expect(inner[seqContentStart + 1]).toBe(64);
        const seedStart = seqContentStart + 2;
        const seed = inner.subarray(seedStart, seedStart + 64);
        const expOffset = seedStart + 64;
        expect(inner[expOffset]).toBe(0x04);
        const expLenBytes = inner[expOffset + 1] >= 0x80 ? inner[expOffset + 1] - 0x80 : 0;
        const expStart = expOffset + 2 + expLenBytes;
        const expanded = inner.subarray(expStart);
        expect(expanded.length).toBe(expectedExpandedKeyBytes);
        return { seed, expanded };
      };

      const partsA = extractBothParts(innerA);
      const partsB = extractBothParts(innerB);

      const seedOnlyPkcs8 = wrapInner(encodeDerTlv(0x80, partsA.seed));
      const expandedOnlyPkcs8 = wrapInner(encodeDerTlv(0x04, partsA.expanded));
      const bothPkcs8 = wrapInner(
        encodeDerTlv(0x30, Buffer.concat([encodeDerTlv(0x04, partsA.seed), encodeDerTlv(0x04, partsA.expanded)]))
      );

      await Promise.all(
        [seedOnlyPkcs8, expandedOnlyPkcs8, bothPkcs8].map(async (variantPkcs8) => {
          await expect(service.validatePrivateKey(variantPkcs8)).resolves.toBeUndefined();
          const derivedPub = await service.getPublicKeyFromPrivateKey(variantPkcs8);
          expect(derivedPub.equals(publicKey)).toBe(true);
          const { ciphertext: vCt, sharedSecret: vSs } = await service.encapsulate(derivedPub);
          const vDecap = await service.decapsulate(variantPkcs8, vCt);
          expect(vDecap.equals(vSs)).toBe(true);
        })
      );

      const mismatchedPkcs8 = wrapInner(
        encodeDerTlv(0x30, Buffer.concat([encodeDerTlv(0x04, partsA.seed), encodeDerTlv(0x04, partsB.expanded)]))
      );
      await expect(service.validatePrivateKey(mismatchedPkcs8)).rejects.toThrow(KemPrivateKeyInvalidError);

      const flippedExpanded = Buffer.from(partsA.expanded);
      flippedExpanded[flippedExpanded.length - 1] = (flippedExpanded[flippedExpanded.length - 1] + 1) % 256;
      const flippedZPkcs8 = wrapInner(
        encodeDerTlv(0x30, Buffer.concat([encodeDerTlv(0x04, partsA.seed), encodeDerTlv(0x04, flippedExpanded)]))
      );
      await expect(service.validatePrivateKey(flippedZPkcs8)).rejects.toThrow(KemPrivateKeyInvalidError);

      const versionIdx = privateKey.indexOf(Buffer.from([0x02, 0x01, 0x00]));
      expect(versionIdx).toBeGreaterThan(0);

      const v2WithoutPubKey = Buffer.from(privateKey);
      v2WithoutPubKey[versionIdx + 2] = 0x01;
      await expect(service.validatePrivateKey(v2WithoutPubKey)).rejects.toThrow(KemPrivateKeyInvalidError);

      const rawPub = extractSpkiPublicKeyBytes(publicKey);
      const otherRawPub = extractSpkiPublicKeyBytes(otherPublicKey);
      const v1BodyWithoutVersion = privateKey.subarray(versionIdx + 3);
      const buildV2 = (embeddedRawPub: Buffer) =>
        encodeDerTlv(
          0x30,
          Buffer.concat([
            Buffer.from([0x02, 0x01, 0x01]),
            v1BodyWithoutVersion,
            encodeDerTlv(0x81, Buffer.concat([Buffer.from([0x00]), embeddedRawPub]))
          ])
        );

      await expect(service.validatePrivateKey(buildV2(rawPub))).resolves.toBeUndefined();
      await expect(service.validatePrivateKey(buildV2(otherRawPub))).rejects.toThrow(KemPrivateKeyInvalidError);

      const invalidExpandedPkcs8 = Buffer.from(
        AsnConvert.serialize(
          new PrivateKeyInfo({
            version: parsed.version,
            privateKeyAlgorithm: parsed.privateKeyAlgorithm,
            privateKey: new OctetString(encodeDerTlv(0x04, Buffer.alloc(expectedExpandedKeyBytes, 0xff)))
          })
        )
      );
      await expect(service.validatePrivateKey(invalidExpandedPkcs8)).rejects.toThrow(KemPrivateKeyInvalidError);

      const highTagAttr = encodeDerTlv(
        0xa0,
        encodeDerTlv(
          0x30,
          Buffer.concat([
            Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]),
            encodeDerTlv(0x31, Buffer.from([0x9f, 0x1f, 0x01, 0x00]))
          ])
        )
      );
      const withHighTagAttr = encodeDerTlv(
        0x30,
        Buffer.concat([Buffer.from([0x02, 0x01, 0x00]), v1BodyWithoutVersion, highTagAttr])
      );
      await expect(service.validatePrivateKey(withHighTagAttr)).resolves.toBeUndefined();

      let deeplyNested: Buffer = Buffer.from([0x05, 0x00]);
      for (let i = 0; i < 20; i += 1) {
        deeplyNested = encodeDerTlv(0x30, deeplyNested);
      }
      const withDeeplyNestedAttrs = encodeDerTlv(
        0x30,
        Buffer.concat([Buffer.from([0x02, 0x01, 0x00]), v1BodyWithoutVersion, encodeDerTlv(0xa0, deeplyNested)])
      );
      await expect(service.validatePrivateKey(withDeeplyNestedAttrs)).rejects.toThrow(KemPrivateKeyInvalidError);

      const berBody = Buffer.concat([
        privateKey.subarray(4, versionIdx),
        Buffer.from([0x02, 0x81, 0x01, 0x00]),
        privateKey.subarray(versionIdx + 3)
      ]);
      const nonCanonicalBer = Buffer.concat([
        Buffer.from([0x30, 0x82, Math.floor(berBody.length / 256), berBody.length % 256]),
        berBody
      ]);
      await expect(service.validatePrivateKey(nonCanonicalBer)).rejects.toThrow(KemPrivateKeyInvalidError);

      expect(publicKey.length).toBeGreaterThan(0);

      const { ciphertext, sharedSecret } = await service.encapsulate(publicKey);
      expect(ciphertext).toHaveLength(expectedCiphertextBytes);
      expect(sharedSecret).toHaveLength(32);

      const recovered = await service.decapsulate(privateKey, ciphertext);
      expect(recovered.equals(sharedSecret)).toBe(true);
    });

    it("rejects wrong-length ciphertext and applies implicit rejection on tampered ciphertext", async ({ skip }) => {
      if (!pqcAvailable) skip();

      const service = kemService(algorithm);
      const privateKey = await service.generatePrivateKey();
      const publicKey = await service.getPublicKeyFromPrivateKey(privateKey);
      const { ciphertext, sharedSecret } = await service.encapsulate(publicKey);

      await expect(service.decapsulate(privateKey, Buffer.alloc(16))).rejects.toThrow(BadRequestError);

      const tampered = Buffer.from(ciphertext);
      tampered[0] = (tampered[0] + 1) % 256;
      const rejectedSecret = await service.decapsulate(privateKey, tampered);
      expect(rejectedSecret).toHaveLength(32);
      expect(rejectedSecret.equals(sharedSecret)).toBe(false);
    });

    it("pins the v1 hybrid wire format independently and rejects tampered, oversized, or cross-key blobs", async ({
      skip
    }) => {
      if (!pqcAvailable) skip();

      const service = kemService(algorithm);
      const privateKey = await service.generatePrivateKey();
      const publicKey = await service.getPublicKeyFromPrivateKey(privateKey);
      const otherPrivateKey = await service.generatePrivateKey();

      const dataKey = Buffer.alloc(32, 0x42);
      const wrapped = await service.wrapKey(publicKey, dataKey);

      expect(wrapped[0]).toBe(0x01);
      expect(wrapped[1]).toBe(expectedAlgId);
      const ctStart = 2;
      const ctEnd = ctStart + expectedCiphertextBytes;
      const ivEnd = ctEnd + 12;
      const tagEnd = ivEnd + 16;
      const header = Buffer.from([0x01, expectedAlgId]);
      const kemCt = wrapped.subarray(ctStart, ctEnd);
      const iv = wrapped.subarray(ctEnd, ivEnd);
      const authTag = wrapped.subarray(ivEnd, tagEnd);
      const encrypted = wrapped.subarray(tagEnd);
      expect(encrypted).toHaveLength(dataKey.length);

      const sharedSecret = await service.decapsulate(privateKey, kemCt);
      const kek = Buffer.from(
        nodeCrypto.hkdfSync("sha256", sharedSecret, kemCt, Buffer.from(`infisical-kms-ml-kem-wrap-v1:${algorithm}`), 32)
      );
      const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", kek, iv);
      decipher.setAAD(Buffer.concat([header, kemCt]));
      decipher.setAuthTag(authTag);
      const independentPlaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]);
      expect(independentPlaintext.equals(dataKey)).toBe(true);

      const unwrapped = await service.unwrapKey(privateKey, wrapped);
      expect(unwrapped.equals(dataKey)).toBe(true);

      const tamperedCiphertext = Buffer.from(wrapped);
      tamperedCiphertext[5] = (tamperedCiphertext[5] + 1) % 256;
      await expect(service.unwrapKey(privateKey, tamperedCiphertext)).rejects.toThrow(KemWrappedKeyInvalidError);

      const tamperedTag = Buffer.from(wrapped);
      tamperedTag[ivEnd] = (tamperedTag[ivEnd] + 1) % 256;
      await expect(service.unwrapKey(privateKey, tamperedTag)).rejects.toThrow(KemWrappedKeyInvalidError);

      const tamperedPayload = Buffer.from(wrapped);
      tamperedPayload[tamperedPayload.length - 1] = (tamperedPayload[tamperedPayload.length - 1] + 1) % 256;
      await expect(service.unwrapKey(privateKey, tamperedPayload)).rejects.toThrow(KemWrappedKeyInvalidError);

      const tamperedVersion = Buffer.from(wrapped);
      tamperedVersion[0] = 0x02;
      await expect(service.unwrapKey(privateKey, tamperedVersion)).rejects.toThrow(KemWrappedKeyInvalidError);

      const oversizedEnvelope = Buffer.alloc(tagEnd + MAX_KEM_WRAP_PLAINTEXT_BYTES + 1, 0x01);
      oversizedEnvelope[0] = 0x01;
      oversizedEnvelope[1] = expectedAlgId;
      await expect(service.unwrapKey(privateKey, oversizedEnvelope)).rejects.toThrow(KemWrappedKeyInvalidError);

      await expect(service.unwrapKey(otherPrivateKey, wrapped)).rejects.toThrow(KemWrappedKeyInvalidError);
      await expect(service.unwrapKey(privateKey, Buffer.alloc(10))).rejects.toThrow(KemWrappedKeyInvalidError);
      await expect(service.wrapKey(publicKey, Buffer.alloc(0))).rejects.toThrow(BadRequestError);
      await expect(service.wrapKey(publicKey, Buffer.alloc(MAX_KEM_WRAP_PLAINTEXT_BYTES + 1))).rejects.toThrow(
        BadRequestError
      );
    });
  });
});
