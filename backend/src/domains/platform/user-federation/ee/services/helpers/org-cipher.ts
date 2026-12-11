import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

export type TOrgCipher = {
  encrypt: (value: string) => Buffer;
  // A value a patch leaves out stays out.
  encryptOptional: (value: string | undefined) => Buffer | undefined;
  // A column with nothing stored reads as an empty string.
  decrypt: (cipherTextBlob: Buffer | null | undefined) => string;
};

// Encrypts and decrypts SSO secrets under the org's data key, fetched once per call.
export const orgCipher = async (kmsDataKeyService: TKmsDataKeyService, orgId: string): Promise<TOrgCipher> => {
  const { encryptor, decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
    type: KmsDataKey.Organization,
    orgId
  });
  const encrypt = (value: string) => encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
  return {
    encrypt,
    encryptOptional: (value) => (value === undefined ? undefined : encrypt(value)),
    decrypt: (cipherTextBlob) => (cipherTextBlob ? decryptor({ cipherTextBlob }).toString() : "")
  };
};
