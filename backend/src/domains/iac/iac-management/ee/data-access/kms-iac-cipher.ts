import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import { TIacCipher } from "../services/dependencies";

// IaC data is encrypted with the project's data key, the same key a project's secrets use, so an external KMS
// configured for the project covers its state, plans, logs and variables too.
export class KmsIacCipher implements TIacCipher {
  constructor(private readonly kmsDataKeyService: TKmsDataKeyService) {}

  async encrypt(projectId: string, plainText: Buffer): Promise<Buffer> {
    const { encryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });
    return encryptor({ plainText }).cipherTextBlob;
  }

  async decrypt(projectId: string, cipherText: Buffer): Promise<Buffer> {
    const [plainText] = await this.decryptMany(projectId, [cipherText]);
    return plainText;
  }

  // Opening the data key is a remote call when the project uses an external KMS, so a batch opens it once.
  async decryptMany(projectId: string, cipherTexts: Buffer[]): Promise<Buffer[]> {
    if (cipherTexts.length === 0) return [];
    const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });
    return cipherTexts.map((cipherTextBlob) => decryptor({ cipherTextBlob }));
  }
}
