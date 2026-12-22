import { ExternalSystemError } from "@app/domains/lib/errors";

import { LiveRootKeys } from "./live-root-keys";
import { RootKey } from "./root-key";
import { RootKeyCiphertext } from "./root-key-ciphertext";
import { RootKeyCiphertextUndecryptableError } from "./root-key-ciphertext-undecryptable-error";

describe("LiveRootKeys", () => {
  test("should write root key 1 values the bare root key reads, as a pod of the previous release does", () => {
    // Setup
    const rootKey = RootKey.generate();
    const rootKeys = LiveRootKeys.single(rootKey);

    // Action
    const cipherText = rootKeys.encrypt(Buffer.from("secret"));

    // Assert
    expect(rootKey.decrypt(cipherText).toString()).toBe("secret");
  });

  test("should encrypt with the write version and still decrypt what older root keys wrote", () => {
    // Setup
    const first = RootKey.generate();
    const second = RootKey.generate();
    const before = LiveRootKeys.single(first).encrypt(Buffer.from("old"));
    const rootKeys = LiveRootKeys.of(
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
    const written = LiveRootKeys.of([{ version: 2, rootKey: second }], 2).encrypt(Buffer.from("x"));
    const rootKeys = LiveRootKeys.single(RootKey.generate());

    // Action
    const result = () => rootKeys.decrypt(written);

    // Assert
    expect(result).toThrow(RootKeyCiphertextUndecryptableError);
    expect(result).toThrow("root key version 2");
  });

  test("should refuse a set that cannot encrypt", () => {
    // Action
    const result = () => LiveRootKeys.of([{ version: 1, rootKey: RootKey.generate() }], 2);

    // Assert
    expect(result).toThrow(ExternalSystemError);
    expect(result).toThrow("Root key version 2 encrypts new values");
  });

  test("should refuse two copies of one version that hold different keys", () => {
    // Action
    const result = () =>
      LiveRootKeys.of(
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
    const rootKeys = LiveRootKeys.of(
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

describe("LiveRootKeys.isOnWriteKey", () => {
  test("should tell a value on the write key from one an older root key wrote", () => {
    // Setup
    const first = RootKey.generate();
    const second = RootKey.generate();
    const rootKeys = LiveRootKeys.of(
      [
        { version: 1, rootKey: first },
        { version: 2, rootKey: second }
      ],
      2
    );
    const older = LiveRootKeys.single(first).encrypt(Buffer.from("old"));
    const newer = rootKeys.encrypt(Buffer.from("new"));

    // Action
    const result = [rootKeys.isOnWriteKey(older), rootKeys.isOnWriteKey(newer)];

    // Assert
    expect(result).toEqual([false, true]);
  });

  test("should read a value with no trailer as on root key 1 for an instance that never rotated", () => {
    // Setup
    const rootKeys = LiveRootKeys.single(RootKey.generate());

    // Action
    const result = rootKeys.isOnWriteKey(rootKeys.encrypt(Buffer.from("x")));

    // Assert
    expect(result).toBe(true);
  });
});

describe("LiveRootKeys.reseal", () => {
  test("should move a value an older root key wrote to the write key", () => {
    // Setup
    const first = RootKey.generate();
    const second = RootKey.generate();
    const before = LiveRootKeys.single(first).encrypt(Buffer.from("archived material"));
    const rootKeys = LiveRootKeys.of(
      [
        { version: 1, rootKey: first },
        { version: 2, rootKey: second }
      ],
      2
    );

    // Action
    const after = rootKeys.reseal(before);

    // Assert
    expect(RootKeyCiphertext.readings(after)[0].keyVersion).toBe(2);
    expect(
      LiveRootKeys.of([{ version: 2, rootKey: second }], 2)
        .decrypt(after)
        .toString()
    ).toBe("archived material");
  });

  test("should name the version it has not loaded when it cannot open the value", () => {
    // Setup
    const written = LiveRootKeys.of([{ version: 2, rootKey: RootKey.generate() }], 2).encrypt(Buffer.from("x"));
    const rootKeys = LiveRootKeys.single(RootKey.generate());

    // Action
    const result = () => rootKeys.reseal(written);

    // Assert
    expect(result).toThrow(RootKeyCiphertextUndecryptableError);
  });
});

describe("LiveRootKeys.admit", () => {
  test("should decrypt with an admitted key and keep encrypting with the key it booted with", () => {
    // Setup
    const first = RootKey.generate();
    const second = RootKey.generate();
    const rootKeys = LiveRootKeys.single(first);
    const writtenElsewhere = LiveRootKeys.of(
      [
        { version: 1, rootKey: first },
        { version: 2, rootKey: second }
      ],
      2
    ).encrypt(Buffer.from("written after the promotion"));

    // Action
    rootKeys.admit(2, second);

    // Assert
    expect(rootKeys.decrypt(writtenElsewhere).toString()).toBe("written after the promotion");
    expect([rootKeys.writeVersion, rootKeys.newestVersion, rootKeys.versions]).toEqual([1, 2, [1, 2]]);
    expect(rootKeys.cookieSigningKey()).toBe(first.cookieSigningKey());
    expect(first.decrypt(rootKeys.encrypt(Buffer.from("new value"))).toString()).toBe("new value");
  });

  test("should refuse a key that differs from the one it holds for that version", () => {
    // Setup
    const rootKeys = LiveRootKeys.single(RootKey.generate());

    // Action
    const result = () => rootKeys.admit(1, RootKey.generate());

    // Assert
    expect(result).toThrow(ExternalSystemError);
    expect(result).toThrow("Two stored copies of root key version 1 hold different keys");
  });
});
