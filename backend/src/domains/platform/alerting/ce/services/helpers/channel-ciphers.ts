import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import { TAlertChannelCipher, TAlertChannelCiphers } from "../dependencies";

export class AlertChannelCiphers implements TAlertChannelCiphers {
  constructor(private readonly kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">) {}

  async forScope({ orgId, projectId }: { orgId: string; projectId?: string | null }): Promise<TAlertChannelCipher> {
    const { encryptor, decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey(
      projectId ? { type: KmsDataKey.SecretManager, projectId } : { type: KmsDataKey.Organization, orgId }
    );
    return {
      encrypt: (config) => encryptor({ plainText: Buffer.from(JSON.stringify(config)) }).cipherTextBlob,
      decrypt: (encryptedConfig) =>
        JSON.parse(decryptor({ cipherTextBlob: encryptedConfig }).toString()) as Record<string, unknown>
    };
  }
}
