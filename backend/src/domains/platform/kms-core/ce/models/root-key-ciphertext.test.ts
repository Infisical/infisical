import { randomBytes } from "node:crypto";

import { symmetricCipherService, SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";

import fixture from "../testing/fixtures/root-key-ciphertext-wire-format.json";
import { kmsWireFormatFixture } from "../testing/kms-wire-format-fixture";
import { RootKey } from "./root-key";
import { RootKeyCiphertext } from "./root-key-ciphertext";
import { RootKeyCiphertextUndecryptableError } from "./root-key-ciphertext-undecryptable-error";

const b64 = (value: string) => Buffer.from(value, "base64");
const PLAIN_TEXT = Buffer.from("a value worth keeping");

const keysOf = (keys: Record<number, RootKey>) => (version: number) => keys[version] ?? null;

describe("RootKeyCiphertext.encode", () => {
  test("should leave a root key 1 value exactly as AES-GCM produced it", () => {
    // Setup
    const blob = RootKey.generate().encrypt(PLAIN_TEXT);

    // Action
    const encoded = RootKeyCiphertext.encode(blob, 1);

    // Assert
    expect(encoded).toEqual(blob);
  });

  test("should append the 4-byte version and the r02 marker for a later root key", () => {
    // Setup
    const blob = RootKey.generate().encrypt(PLAIN_TEXT);

    // Action
    const encoded = RootKeyCiphertext.encode(blob, 258);

    // Assert
    expect(encoded.subarray(0, blob.length)).toEqual(blob);
    expect(encoded.subarray(blob.length).toString("hex")).toBe(`00000102${Buffer.from("r02").toString("hex")}`);
  });

  test("should refuse a version that is not a whole number from 1 to 4294967295", () => {
    // Setup
    const blob = RootKey.generate().encrypt(PLAIN_TEXT);

    // Action & Assert
    [0, -1, 1.5, 4294967296, Number.NaN].forEach((version) =>
      expect(() => RootKeyCiphertext.encode(blob, version)).toThrow(RangeError)
    );
  });
});

describe("RootKeyCiphertext.readings", () => {
  test("should read a value without a trailer as root key 1 only", () => {
    // Setup
    const blob = RootKey.generate().encrypt(PLAIN_TEXT);

    // Action
    const readings = RootKeyCiphertext.readings(blob);

    // Assert
    expect(readings.map((reading) => reading.keyVersion)).toEqual([1]);
    expect(readings[0].cipherText).toEqual(blob);
  });

  test("should try the marked version first, then the whole value as root key 1", () => {
    // Setup
    const blob = RootKey.generate().encrypt(PLAIN_TEXT);
    const encoded = RootKeyCiphertext.encode(blob, 2);

    // Action
    const readings = RootKeyCiphertext.readings(encoded);

    // Assert
    expect(readings.map((reading) => reading.keyVersion)).toEqual([2, 1]);
    expect(readings[0].cipherText).toEqual(blob);
    expect(readings[1].cipherText).toEqual(encoded);
  });

  test("should take the version from any trailer, even 0 or 1, and still end with the whole value as root key 1", () => {
    // Setup
    const blob = RootKey.generate().encrypt(PLAIN_TEXT);
    const withTrailer = (version: number) => {
      const trailer = Buffer.alloc(4);
      trailer.writeUInt32BE(version, 0);
      return Buffer.concat([blob, trailer, Buffer.from("r02")]);
    };

    // Action
    const readings = [0, 1].map((version) => RootKeyCiphertext.readings(withTrailer(version)));

    // Assert
    expect(readings.map((reading) => reading.map((candidate) => candidate.keyVersion))).toEqual([
      [0, 1],
      [1, 1]
    ]);
    readings.forEach((reading) => expect(reading[1].cipherText).toEqual(withTrailer(reading[0].keyVersion)));
  });

  test("should ignore a marker on a value too short to hold AES-GCM output and a trailer", () => {
    // Setup
    const short = Buffer.concat([randomBytes(28), Buffer.from([0, 0, 0, 2]), Buffer.from("r02")]).subarray(1);

    // Action
    const readings = RootKeyCiphertext.readings(short);

    // Assert
    expect(readings.map((reading) => reading.keyVersion)).toEqual([1]);
  });
});

describe("RootKeyCiphertext.open", () => {
  test("should decrypt each value with the root key its version names", () => {
    // Setup
    const rootKey1 = RootKey.generate();
    const rootKey2 = RootKey.generate();
    const fromKey1 = RootKeyCiphertext.encode(rootKey1.encrypt(PLAIN_TEXT), 1);
    const fromKey2 = RootKeyCiphertext.encode(rootKey2.encrypt(PLAIN_TEXT), 2);
    const keyFor = keysOf({ 1: rootKey1, 2: rootKey2 });

    // Action
    const opened = [fromKey1, fromKey2].map((blob) => RootKeyCiphertext.open(blob, keyFor));

    // Assert
    expect(opened).toEqual([PLAIN_TEXT, PLAIN_TEXT]);
  });

  test("should name the version it holds no key for, so the caller can reload and retry", () => {
    // Setup
    const fromKey2 = RootKeyCiphertext.encode(RootKey.generate().encrypt(PLAIN_TEXT), 2);

    // Action
    const result = () => RootKeyCiphertext.open(fromKey2, keysOf({ 1: RootKey.generate() }));

    // Assert
    expect(result).toThrow(RootKeyCiphertextUndecryptableError);
    expect(result).toThrow("The value was encrypted with root key version 2, which this instance has not loaded");
    try {
      result();
    } catch (error) {
      expect((error as RootKeyCiphertextUndecryptableError).missingVersions).toEqual([2]);
    }
  });

  test("should refuse a value no loaded root key decrypts, naming no missing version", () => {
    // Setup
    const fromAnotherKey = RootKey.generate().encrypt(PLAIN_TEXT);

    // Action
    const result = () => RootKeyCiphertext.open(fromAnotherKey, keysOf({ 1: RootKey.generate() }));

    // Assert
    expect(result).toThrow("No loaded root key could decrypt the value");
  });
});

describe("Root key ciphertext wire format (frozen fixtures)", () => {
  const keyFor = keysOf({
    1: RootKey.fromBytes(b64(fixture.rootKeys["1"])),
    2: RootKey.fromBytes(b64(fixture.rootKeys["2"])),
    3: RootKey.fromBytes(b64(fixture.rootKeys["3"]))
  });
  const plainText = b64(fixture.plainText);

  test("should decrypt the frozen values of root keys 1, 2 and 3", () => {
    // Setup
    const { rootKey1, rootKey2, rootKey3 } = fixture.vectors;

    // Action
    const opened = [rootKey1, rootKey2, rootKey3].map((value) => RootKeyCiphertext.open(b64(value), keyFor));

    // Assert
    expect(opened).toEqual([plainText, plainText, plainText]);
  });

  test("should encode the frozen values byte for byte", () => {
    // Setup
    const { rootKey1, rootKey2, rootKey3 } = fixture.vectors;
    const body = (value: string) => b64(value).subarray(0, -7);

    // Action
    const encoded = [
      RootKeyCiphertext.encode(b64(rootKey1), 1),
      RootKeyCiphertext.encode(body(rootKey2), 2),
      RootKeyCiphertext.encode(body(rootKey3), 3)
    ];

    // Assert
    expect(encoded).toEqual([b64(rootKey1), b64(rootKey2), b64(rootKey3)]);
  });

  test("should read a root key 1 value whose tag ends in a trailer by chance as root key 1", () => {
    // Setup
    const { cipherText, trailerVersion } = fixture.vectors.rootKey1EndingInTrailerByChance;
    const readings = RootKeyCiphertext.readings(b64(cipherText));

    // Action
    const withoutThatVersion = RootKeyCiphertext.open(b64(cipherText), keyFor);
    const withAKeyForThatVersion = RootKeyCiphertext.open(b64(cipherText), (version) =>
      version === trailerVersion ? RootKey.generate() : keyFor(version)
    );

    // Assert
    expect(readings.map((reading) => reading.keyVersion)).toEqual([trailerVersion, 1]);
    expect([withoutThatVersion, withAKeyForThatVersion]).toEqual([plainText, plainText]);
  });

  test("should read the root key value the previous service wrote as root key 1", () => {
    // Setup
    const previous = kmsWireFormatFixture();
    const [config] = previous.rows.kmsRootConfig;
    const rootKey = RootKey.fromBytes(
      symmetricCipherService(SymmetricKeyAlgorithm.AES_GCM_256).decrypt(
        config.encryptedRootKey as Buffer,
        Buffer.from(previous.encryptionKey, "utf8")
      )
    );

    // Action
    const opened = RootKeyCiphertext.open(b64(previous.vectors.rootKey.cipherTextBlob), keysOf({ 1: rootKey }));

    // Assert
    expect(opened).toEqual(b64(previous.vectors.rootKey.plainText));
  });
});
