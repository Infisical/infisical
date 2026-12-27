import { RuleViolationError } from "@app/domains/lib/errors";
import { KmsKeyUsage, TKmsKeyDetails } from "@app/domains/platform/kms-core/ce/module";
import { isKemAlgorithm, kemService } from "@app/lib/crypto/kem";
import {
  AsymmetricKeyAlgorithm,
  getSigningAlgorithmsForKeyAlgorithm,
  publicKeyToJwk,
  SigningAlgorithm,
  signingService,
  TPublicJwk
} from "@app/lib/crypto/sign";

import { CmekType } from "./cmek-type";

// A project's own KMS key. It can be restored from any KMS Core key, so `isCmek` and `assertCustomerManaged` say
// whether it is one.
export class Cmek {
  private constructor(
    readonly id: string,
    readonly name: string,
    private readonly description: string | null,
    private readonly orgId: string,
    readonly projectId: string | null,
    private readonly keyUsage: string,
    private readonly isDisabled: boolean,
    private readonly isReserved: boolean,
    private readonly isExportable: boolean,
    private readonly hasDeleteProtection: boolean,
    private readonly isPublicKeyPublished: boolean,
    private readonly kmipMetadata: unknown,
    private readonly createdAt: Date,
    private readonly updatedAt: Date,
    private readonly isExternal: boolean,
    // Only an external key has no algorithm or version.
    private readonly algorithm: string | undefined,
    private readonly keyVersion: number | undefined
  ) {}

  static restore(details: TKmsKeyDetails): Cmek {
    return new Cmek(
      details.id,
      details.name,
      details.description,
      details.orgId,
      details.projectId,
      details.keyUsage,
      details.isDisabled,
      details.isReserved,
      details.isExportable,
      details.hasDeleteProtection,
      details.isPublicKeyPublished,
      details.kmipMetadata,
      details.createdAt,
      details.updatedAt,
      details.isExternal,
      details.encryptionAlgorithm,
      details.version
    );
  }

  get encryptionAlgorithm(): string {
    return this.algorithm as string;
  }

  get version(): number {
    return this.keyVersion as number;
  }

  get isCmek(): boolean {
    return !this.isReserved && !this.isExternal;
  }

  belongsToOrg(orgId: string): boolean {
    return this.orgId === orgId;
  }

  // Returns the project that owns the key.
  assertCustomerManaged({ withId = false }: { withId?: boolean } = {}): string {
    if (!this.projectId || this.isReserved) {
      throw new RuleViolationError({ message: `${this.label(withId)} is not customer managed` });
    }
    return this.projectId;
  }

  assertEnabled({ withId = false }: { withId?: boolean } = {}): void {
    if (this.isDisabled) throw new RuleViolationError({ message: `${this.label(withId)} is disabled` });
  }

  assertExportable(): void {
    if (!this.isExportable) throw new RuleViolationError({ message: "You are not allowed to export this key" });
  }

  assertForMacGeneration(): void {
    this.assertUsage(KmsKeyUsage.GENERATE_VERIFY_MAC, "MAC generation");
  }

  assertForMacVerification(): void {
    this.assertUsage(KmsKeyUsage.GENERATE_VERIFY_MAC, "MAC verification");
  }

  assertForKeyEncapsulation(): void {
    this.assertUsage(KmsKeyUsage.ENCAPSULATE_DECAPSULATE, "key encapsulation");
  }

  signingAlgorithms(): SigningAlgorithm[] {
    this.assertUsage(KmsKeyUsage.SIGN_VERIFY, "signing");
    const signingAlgorithms = getSigningAlgorithmsForKeyAlgorithm(this.encryptionAlgorithm as AsymmetricKeyAlgorithm);
    if (signingAlgorithms.length === 0) {
      throw new RuleViolationError({ message: `Unsupported encryption algorithm: ${this.encryptionAlgorithm}` });
    }
    return signingAlgorithms;
  }

  get isForKeyEncapsulation(): boolean {
    return this.keyUsage === KmsKeyUsage.ENCAPSULATE_DECAPSULATE;
  }

  assertCanPublishPublicKey(): void {
    this.type.assertCanPublishPublicKey(this.name);
  }

  // Whether anyone may fetch the public key.
  get isServedPublicly(): boolean {
    return this.isCmek && this.isPublicKeyPublished && !this.isDisabled && this.canPublishPublicKey;
  }

  // Null when the key can't publish its public key. Carries the version so sign-verify key versions can get their own
  // kid later; a published kid can never change.
  get kid(): string | null {
    return this.canPublishPublicKey ? `${this.id}:v${this.version}` : null;
  }

  toPublicJwk(publicKey: Buffer): TPublicJwk {
    return publicKeyToJwk({
      publicKey,
      keyAlgorithm: this.encryptionAlgorithm as AsymmetricKeyAlgorithm,
      kid: this.kid as string
    });
  }

  // Null for keys with no public half (symmetric and HMAC).
  async publicKeyOf(privateKey: Buffer): Promise<Buffer | null> {
    if (Object.values<string>(AsymmetricKeyAlgorithm).includes(this.encryptionAlgorithm)) {
      return signingService(this.encryptionAlgorithm as AsymmetricKeyAlgorithm).getPublicKeyFromPrivateKey(privateKey);
    }
    if (isKemAlgorithm(this.encryptionAlgorithm)) {
      return kemService(this.encryptionAlgorithm).getPublicKeyFromPrivateKey(privateKey);
    }
    return null;
  }

  rotatedTo(version: number): Cmek {
    return Cmek.restore({ ...this.toJSON(), version });
  }

  toJSON(): TKmsKeyDetails {
    return {
      id: this.id,
      name: this.name,
      description: this.description,
      orgId: this.orgId,
      projectId: this.projectId,
      keyUsage: this.keyUsage,
      isDisabled: this.isDisabled,
      isReserved: this.isReserved,
      isExportable: this.isExportable,
      hasDeleteProtection: this.hasDeleteProtection,
      isPublicKeyPublished: this.isPublicKeyPublished,
      kmipMetadata: this.kmipMetadata,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      isExternal: this.isExternal,
      encryptionAlgorithm: this.algorithm,
      version: this.keyVersion
    };
  }

  private get canPublishPublicKey(): boolean {
    return this.type.canPublishPublicKey;
  }

  private get type(): CmekType {
    return CmekType.create({ keyUsage: this.keyUsage, algorithm: this.encryptionAlgorithm });
  }

  private label(withId: boolean): string {
    return withId ? `Key with ID "${this.id}"` : "Key";
  }

  private assertUsage(usage: KmsKeyUsage, purpose: string): void {
    if (this.keyUsage !== usage) {
      throw new RuleViolationError({ message: `Key with ID '${this.id}' is not intended for ${purpose}` });
    }
  }
}
