import { describe, expect, test } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AzureWrappedKey } from "./azure-wrapped-key";

// Written by the first release that wrapped project keys with Azure Key Vault. It must keep decoding.
const GOLDEN_KEY_VERSION = "0698c2156c1a4e1da5b6bab6f6422fd6";
const GOLDEN_CIPHERTEXT_HEX = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const GOLDEN_BLOB_HEX = `0120${Buffer.from(GOLDEN_KEY_VERSION, "ascii").toString("hex")}${GOLDEN_CIPHERTEXT_HEX}`;

describe("AzureWrappedKey.fromBytes", () => {
  test("should read the key version and ciphertext of a stored blob", () => {
    // Action
    const wrapped = AzureWrappedKey.fromBytes(Buffer.from(GOLDEN_BLOB_HEX, "hex"));

    // Assert
    expect(wrapped.keyVersion).toBe(GOLDEN_KEY_VERSION);
    expect(wrapped.ciphertext.toString("hex")).toBe(GOLDEN_CIPHERTEXT_HEX);
  });

  test("should read an RSA 4096 ciphertext", () => {
    // Setup
    const ciphertext = Buffer.alloc(512, 7);
    const blob = AzureWrappedKey.create({ keyVersion: GOLDEN_KEY_VERSION, ciphertext }).toBytes();

    // Action
    const wrapped = AzureWrappedKey.fromBytes(blob);

    // Assert
    expect(wrapped.ciphertext.equals(ciphertext)).toBe(true);
  });

  test.each([
    ["an empty blob", ""],
    ["a header with nothing after it", "0120"],
    ["another format byte", `0220${Buffer.from(GOLDEN_KEY_VERSION).toString("hex")}aa`],
    ["a version length of zero", "0100aa"],
    ["a version length over the limit", `0141${"61".repeat(65)}aa`],
    ["a version longer than the blob", "012061"],
    ["a version with no ciphertext after it", `0120${Buffer.from(GOLDEN_KEY_VERSION).toString("hex")}`],
    ["a version with a path separator", `0104${Buffer.from("a/b1").toString("hex")}aa`],
    ["a version that climbs out of the path", `0104${Buffer.from("..%2").toString("hex")}aa`],
    ["a version with a non-ASCII byte", "010261ffaa"],
    // AWS KMS and GCP KMS ciphertexts: neither may pass for an Azure blob.
    ["an AWS KMS ciphertext", "0102020078a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90"],
    ["a GCP KMS ciphertext", "0a2400a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90"]
  ])("should refuse %s", (_name, hex) => {
    // Action + Assert
    expect(() => AzureWrappedKey.fromBytes(Buffer.from(hex, "hex"))).toThrow(RuleViolationError);
  });

  test("should refuse a ciphertext over the limit", () => {
    // Setup
    const blob = Buffer.concat([
      Buffer.from([0x01, GOLDEN_KEY_VERSION.length]),
      Buffer.from(GOLDEN_KEY_VERSION),
      Buffer.alloc(1025, 1)
    ]);

    // Action + Assert
    expect(() => AzureWrappedKey.fromBytes(blob)).toThrow(RuleViolationError);
  });
});

describe("AzureWrappedKey.toBytes", () => {
  test("should write the stored format byte for byte", () => {
    // Setup
    const wrapped = AzureWrappedKey.create({
      keyVersion: GOLDEN_KEY_VERSION,
      ciphertext: Buffer.from(GOLDEN_CIPHERTEXT_HEX, "hex")
    });

    // Action + Assert
    expect(wrapped.toBytes().toString("hex")).toBe(GOLDEN_BLOB_HEX);
  });
});

describe("AzureWrappedKey.create", () => {
  test.each([[""], ["a".repeat(65)], ["abc/def"], ["abc def"], ["abc-def"], ["é"]])(
    "should refuse the key version %j",
    (keyVersion) => {
      // Action + Assert
      expect(() => AzureWrappedKey.create({ keyVersion, ciphertext: Buffer.from([1]) })).toThrow(RuleViolationError);
    }
  );

  test("should refuse an empty ciphertext", () => {
    // Action + Assert
    expect(() => AzureWrappedKey.create({ keyVersion: GOLDEN_KEY_VERSION, ciphertext: Buffer.alloc(0) })).toThrow(
      RuleViolationError
    );
  });
});
