import { generateKeyPairSync } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { KmsKeyUsage, TKmsKeyDetails } from "@app/domains/platform/kms-core/ce/module";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { AsymmetricKeyAlgorithm, SigningAlgorithm } from "@app/lib/crypto/sign";

import { Cmek } from "./cmek";

const newDetails = (overrides: Partial<TKmsKeyDetails> = {}): TKmsKeyDetails => ({
  id: "key-1",
  name: "payments",
  description: "Card data",
  orgId: "org-1",
  projectId: "project-1",
  keyUsage: KmsKeyUsage.ENCRYPT_DECRYPT,
  isDisabled: false,
  isReserved: false,
  isExportable: true,
  hasDeleteProtection: false,
  isPublicKeyPublished: false,
  kmipMetadata: null,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-02"),
  isExternal: false,
  encryptionAlgorithm: SymmetricKeyAlgorithm.AES_GCM_256,
  version: 3,
  ...overrides
});

const newSigningKey = (overrides: Partial<TKmsKeyDetails> = {}) =>
  Cmek.restore(
    newDetails({
      keyUsage: KmsKeyUsage.SIGN_VERIFY,
      encryptionAlgorithm: AsymmetricKeyAlgorithm.ECC_NIST_P256,
      isPublicKeyPublished: true,
      ...overrides
    })
  );

const refusal = (message: string) => new RuleViolationError({ message });

describe("Cmek.toJSON", () => {
  test("should give back every field it was restored from", () => {
    // Setup
    const details = [
      newDetails({ kmipMetadata: { tag: 1 } }),
      newDetails({ isExternal: true, encryptionAlgorithm: undefined, version: undefined })
    ];

    // Action
    const records = details.map((record) => Cmek.restore(record).toJSON());

    // Assert
    expect(records).toEqual(details);
  });
});

describe("Cmek.isCmek", () => {
  test.each([
    ["an internal key", {}, true],
    ["a reserved key", { isReserved: true }, false],
    ["an external key", { isExternal: true, encryptionAlgorithm: undefined, version: undefined }, false]
  ])("should say whether %s is one", (_, overrides, expected) => {
    // Action
    const key = Cmek.restore(newDetails(overrides));

    // Assert
    expect(key.isCmek).toBe(expected);
  });
});

describe("Cmek.belongsToOrg", () => {
  test("should be true only for the key's own org", () => {
    // Setup
    const key = Cmek.restore(newDetails());

    // Action
    const answers = [key.belongsToOrg("org-1"), key.belongsToOrg("org-2")];

    // Assert
    expect(answers).toEqual([true, false]);
  });
});

describe("Cmek.assertCustomerManaged", () => {
  test("should return the project that owns the key", () => {
    // Action
    const projectId = Cmek.restore(newDetails()).assertCustomerManaged();

    // Assert
    expect(projectId).toBe("project-1");
  });

  test.each([
    ["a reserved key", { isReserved: true }],
    ["a key of no project", { projectId: null }]
  ])("should refuse %s, with the key's id when asked", (_, overrides) => {
    // Setup
    const key = Cmek.restore(newDetails(overrides));

    // Action
    const [plain, withId] = [() => key.assertCustomerManaged(), () => key.assertCustomerManaged({ withId: true })];

    // Assert
    expect(plain).toThrow(refusal("Key is not customer managed"));
    expect(withId).toThrow(refusal('Key with ID "key-1" is not customer managed'));
  });
});

describe("Cmek.assertEnabled", () => {
  test("should refuse a disabled key, with the key's id when asked", () => {
    // Setup
    const key = Cmek.restore(newDetails({ isDisabled: true }));

    // Action
    const [plain, withId] = [() => key.assertEnabled(), () => key.assertEnabled({ withId: true })];

    // Assert
    expect(plain).toThrow(refusal("Key is disabled"));
    expect(withId).toThrow(refusal('Key with ID "key-1" is disabled'));
  });

  test("should allow an enabled key", () => {
    // Setup
    const key = Cmek.restore(newDetails());

    // Action
    const assertEnabled = () => key.assertEnabled();

    // Assert
    expect(assertEnabled).not.toThrow();
  });
});

describe("Cmek.assertExportable", () => {
  test("should refuse a key that can't be exported", () => {
    // Setup
    const key = Cmek.restore(newDetails({ isExportable: false }));

    // Action
    const assertExportable = () => key.assertExportable();

    // Assert
    expect(assertExportable).toThrow(refusal("You are not allowed to export this key"));
  });
});

describe("Cmek usage checks", () => {
  test("should name the use a key isn't intended for", () => {
    // Setup
    const key = Cmek.restore(newDetails());

    // Action
    const [generateMac, verifyMac, encapsulate, listSigningAlgorithms] = [
      () => key.assertForMacGeneration(),
      () => key.assertForMacVerification(),
      () => key.assertForKeyEncapsulation(),
      () => key.signingAlgorithms()
    ];

    // Assert
    expect(generateMac).toThrow(refusal("Key with ID 'key-1' is not intended for MAC generation"));
    expect(verifyMac).toThrow(refusal("Key with ID 'key-1' is not intended for MAC verification"));
    expect(encapsulate).toThrow(refusal("Key with ID 'key-1' is not intended for key encapsulation"));
    expect(listSigningAlgorithms).toThrow(refusal("Key with ID 'key-1' is not intended for signing"));
  });

  test("should allow the key's own use", () => {
    // Setup
    const macKey = Cmek.restore(newDetails({ keyUsage: KmsKeyUsage.GENERATE_VERIFY_MAC }));
    const kemKey = Cmek.restore(newDetails({ keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE }));

    // Action
    const checks = () => {
      macKey.assertForMacGeneration();
      macKey.assertForMacVerification();
      kemKey.assertForKeyEncapsulation();
    };

    // Assert
    expect(checks).not.toThrow();
  });
});

describe("Cmek.signingAlgorithms", () => {
  test("should list what the key's algorithm can sign with", () => {
    // Setup
    const key = newSigningKey();

    // Action
    const algorithms = key.signingAlgorithms();

    // Assert
    expect(algorithms).toEqual([
      SigningAlgorithm.ECDSA_SHA_512,
      SigningAlgorithm.ECDSA_SHA_384,
      SigningAlgorithm.ECDSA_SHA_256
    ]);
  });

  test("should refuse a signing key whose algorithm signs nothing", () => {
    // Setup
    const key = newSigningKey({ encryptionAlgorithm: "unknown" });

    // Action
    const list = () => key.signingAlgorithms();

    // Assert
    expect(list).toThrow(refusal("Unsupported encryption algorithm: unknown"));
  });
});

describe("Cmek public key publishing", () => {
  test("should put the key's id and version in the kid", () => {
    // Action
    const { kid } = newSigningKey();

    // Assert
    expect(kid).toBe("key-1:v3");
  });

  test("should give no kid to a key that can't publish and refuse to publish it", () => {
    // Setup
    const key = Cmek.restore(newDetails());

    // Action
    const publish = () => key.assertCanPublishPublicKey();

    // Assert
    expect(key.kid).toBeNull();
    expect(publish).toThrow(
      refusal(
        "Key 'payments' can't publish its public key. Only sign-verify keys using RSA, ECC or ED25519 can be published."
      )
    );
  });

  test.each([
    ["a published and enabled signing key", {}, true],
    ["an unpublished key", { isPublicKeyPublished: false }, false],
    ["a disabled key", { isDisabled: true }, false],
    ["a reserved key", { isReserved: true }, false],
    ["an external key", { isExternal: true }, false],
    ["a key whose algorithm has no JWK", { encryptionAlgorithm: AsymmetricKeyAlgorithm.ML_DSA_44 }, false]
  ])("should say whether %s is served publicly", (_, overrides, expected) => {
    // Action
    const key = newSigningKey(overrides);

    // Assert
    expect(key.isServedPublicly).toBe(expected);
  });

  test("should turn the public key into a JWK carrying the kid", () => {
    // Setup
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const { x, y } = publicKey.export({ format: "jwk" });

    // Action
    const jwk = newSigningKey().toPublicJwk(publicKey.export({ format: "der", type: "spki" }));

    // Assert
    expect(jwk).toEqual({ kty: "EC", crv: "P-256", use: "sig", alg: "ES256", kid: "key-1:v3", x, y });
  });
});

describe("Cmek.rotatedTo", () => {
  test("should change only the version", () => {
    // Setup
    const key = Cmek.restore(newDetails());

    // Action
    const rotated = key.rotatedTo(4);

    // Assert
    expect(rotated.toJSON()).toEqual({ ...key.toJSON(), version: 4 });
    expect(rotated.isCmek).toBe(true);
    expect(key.version).toBe(3);
  });
});
