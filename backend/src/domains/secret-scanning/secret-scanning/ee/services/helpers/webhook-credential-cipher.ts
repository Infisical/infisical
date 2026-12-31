import { KmsDataKey, type TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import type { TSecretScanningDataSourceCredentials } from "../../models/secret-scanning-types";
import type { TProjectWebhookCredentialCipher, TWebhookCredentialCipher } from "../dependencies";

export class WebhookCredentialCipher implements TWebhookCredentialCipher {
  constructor(private readonly kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">) {}

  async forProject(projectId: string): Promise<TProjectWebhookCredentialCipher> {
    const { encryptor, decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });

    return {
      encrypt: (credentials) => encryptor({ plainText: Buffer.from(JSON.stringify(credentials)) }).cipherTextBlob,
      decrypt: (encryptedCredentials) =>
        JSON.parse(
          decryptor({ cipherTextBlob: encryptedCredentials }).toString()
        ) as TSecretScanningDataSourceCredentials
    };
  }
}
