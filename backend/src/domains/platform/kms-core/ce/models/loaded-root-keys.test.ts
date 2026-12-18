import { ExternalSystemError } from "@app/domains/lib/errors";

import { LoadedRootKeys } from "./loaded-root-keys";
import { RootKey } from "./root-key";
import { RootKeyCiphertext } from "./root-key-ciphertext";
import { RootKeyCiphertextUndecryptableError } from "./root-key-ciphertext-undecryptable-error";

describe("LoadedRootKeys", () => {
  test("should write root key 1 values the bare root key reads, as a pod of the previous release does", () => {
    // Setup
    const rootKey = RootKey.generate();
    const rootKeys = LoadedRootKeys.single(rootKey);

    // Action
    const cipherText = rootKeys.encrypt(Buffer.from("secret"));

    // Assert
    expect(rootKey.decrypt(cipherText).toString()).toBe("secret");
  });

  test("should encrypt with the write version and still decrypt what older root keys wrote", () => {
    // Setup
    const first = RootKey.generate();
    const second = RootKey.generate();
    const before = LoadedRootKeys.single(first).encrypt(Buffer.from("old"));
    const rootKeys = LoadedRootKeys.of(
      [
        { version: 1, rootKey: first },
        { version: 2, rootKey: second }
      ],
      2
    );

    // Action
    const after = rootKeys.encrypt(Buffer.from("new"));

    // Assert
    expect(RootKeyCiphertext.readings(after)[0].keyVersion).toBe(2);
    expect(rootKeys.decrypt(after).toString()).toBe("new");
    expect(rootKeys.decrypt(before).toString()).toBe("old");
  });

  test("should name the version it has not loaded when a value cannot be decrypted", () => {
    // Setup
    const second = RootKey.generate();
    const written = LoadedRootKeys.of([{ version: 2, rootKey: second }], 2).encrypt(Buffer.from("x"));
    const rootKeys = LoadedRootKeys.single(RootKey.generate());

    // Action
    const result = () => rootKeys.decrypt(written);

    // Assert
    expect(result).toThrow(RootKeyCiphertextUndecryptableError);
    expect(result).toThrow("root key version 2");
  });

  test("should refuse a set that cannot encrypt", () => {
    // Action
    const result = () => LoadedRootKeys.of([{ version: 1, rootKey: RootKey.generate() }], 2);

    // Assert
    expect(result).toThrow(ExternalSystemError);
    expect(result).toThrow("Root key version 2 encrypts new values");
  });

  test("should refuse two copies of one version that hold different keys", () => {
    // Action
    const result = () =>
      LoadedRootKeys.of(
        [
          { version: 1, rootKey: RootKey.generate() },
          { version: 1, rootKey: RootKey.generate() }
        ],
        1
      );

    // Assert
    expect(result).toThrow("Two stored copies of root key version 1 hold different keys");
  });

  test("should sign cookies with the write key", () => {
    // Setup
    const first = RootKey.generate();
    const second = RootKey.generate();
    const rootKeys = LoadedRootKeys.of(
      [
        { version: 1, rootKey: first },
        { version: 2, rootKey: second }
      ],
      2
    );

    // Action
    const signingKey = rootKeys.cookieSigningKey();

    // Assert
    expect(signingKey).toBe(second.cookieSigningKey());
    expect(rootKeys.versions).toEqual([1, 2]);
  });
});
