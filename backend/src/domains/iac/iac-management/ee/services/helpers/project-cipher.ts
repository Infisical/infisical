import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

// IaC data is encrypted with the project's data key, the same key a project's secrets use, so an external KMS
// configured for the project covers its state, plans, logs and variables too. Never called inside a transaction.

export const encryptWithProjectKey = async (
  kmsDataKeyService: TKmsDataKeyService,
  projectId: string,
  plainText: Buffer
): Promise<Buffer> => {
  const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
    type: KmsDataKey.SecretManager,
    projectId
  });
  return encryptor({ plainText }).cipherTextBlob;
};

// Opening the data key is a remote call when the project uses an external KMS, so a batch opens it once.
export const decryptManyWithProjectKey = async (
  kmsDataKeyService: TKmsDataKeyService,
  projectId: string,
  cipherTexts: Buffer[]
): Promise<Buffer[]> => {
  if (cipherTexts.length === 0) return [];
  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
    type: KmsDataKey.SecretManager,
    projectId
  });
  return cipherTexts.map((cipherTextBlob) => decryptor({ cipherTextBlob }));
};

export const decryptWithProjectKey = async (
  kmsDataKeyService: TKmsDataKeyService,
  projectId: string,
  cipherText: Buffer
): Promise<Buffer> => {
  const [plainText] = await decryptManyWithProjectKey(kmsDataKeyService, projectId, [cipherText]);
  return plainText;
};
