import { RuleViolationError } from "@app/domains/lib/errors";
import { KmsKeyUsage } from "@app/domains/platform/kms-core/ce/module";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { HmacAlgorithm } from "@app/lib/crypto/hmac";
import { KemAlgorithm } from "@app/lib/crypto/kem";
import { AsymmetricKeyAlgorithm } from "@app/lib/crypto/sign";

import { CmekType } from "./cmek-type";

const { ENCRYPT_DECRYPT, SIGN_VERIFY, GENERATE_VERIFY_MAC, ENCAPSULATE_DECAPSULATE } = KmsKeyUsage;

describe("CmekType.canPublishPublicKey", () => {
  test.each([
    [SIGN_VERIFY, AsymmetricKeyAlgorithm.RSA_2048, true],
    [SIGN_VERIFY, AsymmetricKeyAlgorithm.RSA_4096, true],
    [SIGN_VERIFY, AsymmetricKeyAlgorithm.ECC_NIST_P256, true],
    [SIGN_VERIFY, AsymmetricKeyAlgorithm.ECC_NIST_P384, true],
    [SIGN_VERIFY, AsymmetricKeyAlgorithm.ECC_NIST_P521, true],
    [SIGN_VERIFY, AsymmetricKeyAlgorithm.ED25519, true],
    [SIGN_VERIFY, AsymmetricKeyAlgorithm.ML_DSA_65, false],
    [ENCRYPT_DECRYPT, SymmetricKeyAlgorithm.AES_GCM_256, false],
    [GENERATE_VERIFY_MAC, HmacAlgorithm.HMAC_SHA_256, false],
    [ENCAPSULATE_DECAPSULATE, KemAlgorithm.ML_KEM_768, false],
    [ENCRYPT_DECRYPT, AsymmetricKeyAlgorithm.RSA_2048, false]
  ])("should say whether a %s key using %s can be published: %s", (keyUsage, algorithm, expected) => {
    // Action
    const type = CmekType.create({ keyUsage, algorithm });

    // Assert
    expect(type.canPublishPublicKey).toBe(expected);
  });
});

describe("CmekType.assertCanPublishPublicKey", () => {
  test("should name the key it refuses", () => {
    // Setup
    const type = CmekType.create({ keyUsage: SIGN_VERIFY, algorithm: AsymmetricKeyAlgorithm.ML_DSA_65 });

    // Action
    const publish = () => type.assertCanPublishPublicKey("signer");

    // Assert
    expect(publish).toThrow(
      new RuleViolationError({
        message:
          "Key 'signer' can't publish its public key. Only sign-verify keys using RSA, ECC or ED25519 can be published."
      })
    );
  });
});

describe("CmekType.needsPqcPlan", () => {
  test.each([
    [SIGN_VERIFY, AsymmetricKeyAlgorithm.ML_DSA_44, true],
    [ENCAPSULATE_DECAPSULATE, KemAlgorithm.ML_KEM_512, true],
    [SIGN_VERIFY, AsymmetricKeyAlgorithm.ED25519, false],
    [ENCRYPT_DECRYPT, SymmetricKeyAlgorithm.AES_GCM_128, false],
    [GENERATE_VERIFY_MAC, HmacAlgorithm.HMAC_SHA_512, false]
  ])("should say whether a %s key using %s needs it: %s", (keyUsage, algorithm, expected) => {
    // Action
    const type = CmekType.create({ keyUsage, algorithm });

    // Assert
    expect(type.needsPqcPlan).toBe(expected);
  });
});
