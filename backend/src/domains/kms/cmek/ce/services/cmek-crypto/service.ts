import type { TKmsPermissionService } from "@app/domains/kms/kms/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import {
  KmsCiphertextUndecryptableError,
  KmsWrappedKeyInvalidError,
  TKmsKeyService
} from "@app/domains/platform/kms-core/ce/module";
import { ProjectPermissionCmekActions } from "@app/domains/platform/projects/ce/module";
import type { HmacAlgorithm } from "@app/lib/crypto/hmac";
import type { KemAlgorithm } from "@app/lib/crypto/kem";
import type { SigningAlgorithm } from "@app/lib/crypto/sign";

import { Cmek } from "../../models/cmek";
import { authorizeKeyAction, cmekNotFound, findKeyInOrg, getKeyPermission, requireCmek } from "../helpers/cmek-access";
import { assertCanReadPublicKeyInfo } from "../helpers/public-key-access";

type TKeyInput = { keyId: string; actor: TActorContext };
type TSignInput = TKeyInput & { data: string; signingAlgorithm: SigningAlgorithm; isDigest: boolean };

type TSigningResult = { keyId: string; projectId: string; signingAlgorithm: SigningAlgorithm };
type TMacResult = { keyId: string; projectId: string; macAlgorithm: HmacAlgorithm };
type TKemResult = { keyId: string; keyName: string; projectId: string; kemAlgorithm: KemAlgorithm };

// Every binary value in and out is base64 encoded.
export type TCmekCryptoService = {
  encrypt(input: TKeyInput & { plaintext: string }): Promise<{ ciphertext: string; projectId: string }>;
  decrypt(input: TKeyInput & { ciphertext: string }): Promise<{ plaintext: string; projectId: string }>;
  listSigningAlgorithms(input: TKeyInput): Promise<{ signingAlgorithms: SigningAlgorithm[]; projectId: string }>;
  sign(input: TSignInput): Promise<TSigningResult & { signature: string }>;
  verify(input: TSignInput & { signature: string }): Promise<TSigningResult & { signatureValid: boolean }>;
  generateMac(input: TKeyInput & { data: string }): Promise<TMacResult & { mac: string }>;
  verifyMac(input: TKeyInput & { data: string; mac: string }): Promise<TMacResult & { macValid: boolean }>;
  encapsulate(input: TKeyInput): Promise<TKemResult & { ciphertext: string; sharedSecret: string }>;
  decapsulate(input: TKeyInput & { ciphertext: string }): Promise<TKemResult & { sharedSecret: string }>;
  wrapKey(input: TKeyInput & { plaintext: string }): Promise<TKemResult & { wrappedKey: string }>;
  unwrapKey(input: TKeyInput & { wrappedKey: string }): Promise<TKemResult & { plaintext: string }>;
};

export class CmekCryptoService implements TCmekCryptoService {
  constructor(
    private readonly kmsKeyService: TKmsKeyService,
    private readonly kmsPermissionService: TKmsPermissionService
  ) {}

  async encrypt({ keyId, plaintext, actor }: TKeyInput & { plaintext: string }) {
    const projectId = await this.authorizeCipherUse({ keyId, actor }, ProjectPermissionCmekActions.Encrypt);

    const encrypt = await this.kmsKeyService.encryptWithKmsKey({ kmsId: keyId });
    const { cipherTextBlob } = await encrypt({ plainText: Buffer.from(plaintext, "base64") });
    return { ciphertext: cipherTextBlob.toString("base64"), projectId };
  }

  async decrypt({ keyId, ciphertext, actor }: TKeyInput & { ciphertext: string }) {
    const projectId = await this.authorizeCipherUse({ keyId, actor }, ProjectPermissionCmekActions.Decrypt);

    const decrypt = await this.kmsKeyService.decryptWithKmsKey({ kmsId: keyId });
    try {
      const plaintext = await decrypt({ cipherTextBlob: Buffer.from(ciphertext, "base64") });
      return { plaintext: plaintext.toString("base64"), projectId };
    } catch (err) {
      if (!(err instanceof KmsCiphertextUndecryptableError)) throw err;
      // The ciphertext is caller input, so a blob no key version authenticates is a bad request, not a server fault.
      throw new RuleViolationError({
        message:
          "The ciphertext could not be decrypted with this key. Check that it was encrypted with this key and has not been modified."
      });
    }
  }

  async listSigningAlgorithms({ keyId, actor }: TKeyInput) {
    const key = await requireCmek(this.kmsKeyService, { keyId, actor });
    const { projectId, permission } = await getKeyPermission(this.kmsPermissionService, {
      key,
      actor,
      mustBeEnabled: true
    });
    assertCanReadPublicKeyInfo(permission, { isForKeyEncapsulation: false });
    return { signingAlgorithms: key.signingAlgorithms(), projectId };
  }

  async sign({ keyId, data, signingAlgorithm, isDigest, actor }: TSignInput) {
    const { key, projectId } = await this.authorizeKeyUse({ keyId, actor }, ProjectPermissionCmekActions.Sign);

    const sign = await this.kmsKeyService.signWithKmsKey({ kmsId: keyId });
    const { signature, algorithm } = await sign({ data: Buffer.from(data, "base64"), signingAlgorithm, isDigest });
    return { signature: signature.toString("base64"), keyId: key.id, projectId, signingAlgorithm: algorithm };
  }

  async verify({ keyId, data, signature, signingAlgorithm, isDigest, actor }: TSignInput & { signature: string }) {
    const { key, projectId } = await this.authorizeKeyUse({ keyId, actor }, ProjectPermissionCmekActions.Verify);

    const verify = await this.kmsKeyService.verifyWithKmsKey({ kmsId: keyId, signingAlgorithm });
    const { signatureValid, algorithm } = await verify({
      isDigest,
      data: Buffer.from(data, "base64"),
      signature: Buffer.from(signature, "base64")
    });
    return { signatureValid, keyId: key.id, projectId, signingAlgorithm: algorithm };
  }

  async generateMac({ keyId, data, actor }: TKeyInput & { data: string }) {
    const { key, projectId } = await this.authorizeKeyUse({ keyId, actor }, ProjectPermissionCmekActions.GenerateMac);
    key.assertForMacGeneration();

    const generate = await this.kmsKeyService.generateMac({ kmsId: keyId });
    const { mac, algorithm } = generate({ data: Buffer.from(data, "base64") });
    return { mac: mac.toString("base64"), keyId: key.id, projectId, macAlgorithm: algorithm };
  }

  async verifyMac({ keyId, data, mac, actor }: TKeyInput & { data: string; mac: string }) {
    const { key, projectId } = await this.authorizeKeyUse({ keyId, actor }, ProjectPermissionCmekActions.VerifyMac);
    key.assertForMacVerification();

    const verify = await this.kmsKeyService.verifyMac({ kmsId: keyId });
    const { macValid, algorithm } = verify({ data: Buffer.from(data, "base64"), mac: Buffer.from(mac, "base64") });
    return { macValid, keyId: key.id, projectId, macAlgorithm: algorithm };
  }

  async encapsulate({ keyId, actor }: TKeyInput) {
    const key = await this.authorizeKemUse({ keyId, actor }, ProjectPermissionCmekActions.Encapsulate);

    const encapsulate = await this.kmsKeyService.encapsulateWithKmsKey({ kmsId: keyId });
    const { ciphertext, sharedSecret, algorithm } = await encapsulate();
    return {
      ciphertext: ciphertext.toString("base64"),
      sharedSecret: sharedSecret.toString("base64"),
      ...key,
      kemAlgorithm: algorithm
    };
  }

  async decapsulate({ keyId, ciphertext, actor }: TKeyInput & { ciphertext: string }) {
    const key = await this.authorizeKemUse({ keyId, actor }, ProjectPermissionCmekActions.Decapsulate);

    const decapsulate = await this.kmsKeyService.decapsulateWithKmsKey({ kmsId: keyId });
    const { sharedSecret, algorithm } = await decapsulate({ ciphertext: Buffer.from(ciphertext, "base64") });
    return { sharedSecret: sharedSecret.toString("base64"), ...key, kemAlgorithm: algorithm };
  }

  async wrapKey({ keyId, plaintext, actor }: TKeyInput & { plaintext: string }) {
    const key = await this.authorizeKemUse({ keyId, actor }, ProjectPermissionCmekActions.Encapsulate);

    const wrapKey = await this.kmsKeyService.wrapKeyWithKmsKey({ kmsId: keyId });
    const { wrappedKey, algorithm } = await wrapKey({ plaintext: Buffer.from(plaintext, "base64") });
    return { wrappedKey: wrappedKey.toString("base64"), ...key, kemAlgorithm: algorithm };
  }

  async unwrapKey({ keyId, wrappedKey, actor }: TKeyInput & { wrappedKey: string }) {
    const key = await this.authorizeKemUse({ keyId, actor }, ProjectPermissionCmekActions.Decapsulate);

    const unwrapKey = await this.kmsKeyService.unwrapKeyWithKmsKey({ kmsId: keyId });
    try {
      const { plaintext, algorithm } = await unwrapKey({ wrappedKey: Buffer.from(wrappedKey, "base64") });
      return { plaintext: plaintext.toString("base64"), ...key, kemAlgorithm: algorithm };
    } catch (err) {
      if (!(err instanceof KmsWrappedKeyInvalidError)) throw err;
      throw new RuleViolationError({
        message:
          "The wrapped key could not be unwrapped with this key. Check that it was wrapped with this key and has not been modified."
      });
    }
  }

  // The org's reserved and external keys are refused as not customer managed. Every other operation calls them missing.
  private async authorizeCipherUse(input: TKeyInput, action: ProjectPermissionCmekActions): Promise<string> {
    const key = await findKeyInOrg(this.kmsKeyService, input);
    if (!key) throw cmekNotFound(input.keyId);
    const { projectId } = await authorizeKeyAction(this.kmsPermissionService, {
      key,
      actor: input.actor,
      action,
      mustBeEnabled: true
    });
    return projectId;
  }

  private async authorizeKeyUse(
    input: TKeyInput,
    action: ProjectPermissionCmekActions
  ): Promise<{ key: Cmek; projectId: string }> {
    const key = await requireCmek(this.kmsKeyService, input);
    const { projectId } = await authorizeKeyAction(this.kmsPermissionService, {
      key,
      actor: input.actor,
      action,
      mustBeEnabled: true
    });
    return { key, projectId };
  }

  // Tells only an actor allowed to use the key that it is disabled.
  private async authorizeKemUse(
    input: TKeyInput,
    action: ProjectPermissionCmekActions.Encapsulate | ProjectPermissionCmekActions.Decapsulate
  ): Promise<{ keyId: string; keyName: string; projectId: string }> {
    const key = await requireCmek(this.kmsKeyService, input, { readFrom: ReadFrom.Primary });
    const { projectId } = await authorizeKeyAction(this.kmsPermissionService, { key, actor: input.actor, action });
    key.assertEnabled();
    key.assertForKeyEncapsulation();
    return { keyId: key.id, keyName: key.name, projectId };
  }
}
