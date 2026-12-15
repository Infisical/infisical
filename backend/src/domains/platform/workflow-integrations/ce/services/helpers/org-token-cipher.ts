import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

type TOrgTokenCipher = {
  encrypt(token: string): Buffer;
  decrypt(encryptedToken: Buffer): string;
};

// Bot and access tokens are stored encrypted with the org's data key.
export const orgTokenCipher = async (
  kmsDataKeyService: TKmsDataKeyService,
  orgId: string
): Promise<TOrgTokenCipher> => {
  const { encryptor, decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
    type: KmsDataKey.Organization,
    orgId
  });
  return {
    encrypt: (token) => encryptor({ plainText: Buffer.from(token, "utf8") }).cipherTextBlob,
    decrypt: (encryptedToken) => decryptor({ cipherTextBlob: encryptedToken }).toString("utf8")
  };
};
