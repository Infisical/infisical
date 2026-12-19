import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import type { TLogStreamCredentials, TStreamCredentialCipher } from "../dependencies";

// A stream's credentials are JSON under its org's data key.
export class StreamCredentialCipher implements TStreamCredentialCipher {
  constructor(private readonly kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">) {}

  async encrypt(orgId: string, credentials: TLogStreamCredentials): Promise<Buffer> {
    const { encryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    return encryptor({ plainText: Buffer.from(JSON.stringify(credentials)) }).cipherTextBlob;
  }

  async decrypt(orgId: string, encryptedCredentials: Buffer): Promise<TLogStreamCredentials> {
    const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    return JSON.parse(decryptor({ cipherTextBlob: encryptedCredentials }).toString()) as TLogStreamCredentials;
  }
}
