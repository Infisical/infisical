import { RuleViolationError } from "@app/domains/lib/errors";
import { KmsKeyUsage } from "@app/domains/platform/kms-core/ce/module";
import { isKemAlgorithm } from "@app/lib/crypto/kem";
import { isJwkKeyAlgorithm, isPqcKeyAlgorithm } from "@app/lib/crypto/sign";

// What a key is for and the algorithm it uses. Known before the key exists, so a new key answers to the same rules.
export class CmekType {
  private constructor(
    private readonly keyUsage: string,
    private readonly algorithm: string
  ) {}

  static create({ keyUsage, algorithm }: { keyUsage: string; algorithm: string }): CmekType {
    return new CmekType(keyUsage, algorithm);
  }

  get needsPqcPlan(): boolean {
    return isPqcKeyAlgorithm(this.algorithm) || isKemAlgorithm(this.algorithm);
  }

  get canPublishPublicKey(): boolean {
    return this.keyUsage === KmsKeyUsage.SIGN_VERIFY && isJwkKeyAlgorithm(this.algorithm);
  }

  assertCanPublishPublicKey(keyName: string): void {
    if (!this.canPublishPublicKey) {
      throw new RuleViolationError({
        message: `Key '${keyName}' can't publish its public key. Only sign-verify keys using RSA, ECC or ED25519 can be published.`
      });
    }
  }
}
