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
    const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });
    return decryptor({ cipherTextBlob: cipherText });
  }
}
