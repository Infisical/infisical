import { KmsDataKey, TKmsDataKeyTransaction } from "@app/domains/platform/kms-core/ce/module";

import { TAppConnection, TAppConnectionConfiguration } from "./app-connection-types";

export type TCipherPairSource = Pick<TKmsDataKeyTransaction, "createCipherPairWithDataKey">;

export const encryptAppConnectionCredentials = async ({
  orgId,
  credentials,
  kmsDataKeyService,
  projectId
}: {
  orgId: string;
  credentials: TAppConnection["credentials"];
  kmsDataKeyService: TCipherPairSource;
  projectId: string | null | undefined;
}) => {
  const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey(
    projectId
      ? {
          type: KmsDataKey.SecretManager,
          projectId
        }
      : {
          type: KmsDataKey.Organization,
          orgId
        }
  );

  const { cipherTextBlob: encryptedCredentialsBlob } = encryptor({
    plainText: Buffer.from(JSON.stringify(credentials))
  });

  return encryptedCredentialsBlob;
};

export const decryptAppConnectionCredentials = async ({
  orgId,
  encryptedCredentials,
  kmsDataKeyService,
  projectId
}: {
  orgId: string;
  encryptedCredentials: Buffer;
  kmsDataKeyService: TCipherPairSource;
  projectId: string | null | undefined;
}) => {
  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey(
    projectId
      ? { type: KmsDataKey.SecretManager, projectId }
      : {
          type: KmsDataKey.Organization,
          orgId
        }
  );

  const decryptedPlainTextBlob = decryptor({
    cipherTextBlob: encryptedCredentials
  });

  return JSON.parse(decryptedPlainTextBlob.toString()) as TAppConnection["credentials"];
};

export const encryptAppConnectionConfiguration = async ({
  orgId,
  configuration,
  kmsDataKeyService,
  projectId
}: {
  orgId: string;
  configuration: TAppConnectionConfiguration;
  kmsDataKeyService: TCipherPairSource;
  projectId: string | null | undefined;
}) => {
  if (!configuration) return null;

  const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey(
    projectId
      ? {
          type: KmsDataKey.SecretManager,
          projectId
        }
      : {
          type: KmsDataKey.Organization,
          orgId
        }
  );

  const { cipherTextBlob: encryptedConfigurationBlob } = encryptor({
    plainText: Buffer.from(JSON.stringify(configuration))
  });

  return encryptedConfigurationBlob;
};

export const decryptAppConnectionConfiguration = async ({
  orgId,
  encryptedConfiguration,
  kmsDataKeyService,
  projectId
}: {
  orgId: string;
  encryptedConfiguration: Buffer | null | undefined;
  kmsDataKeyService: TCipherPairSource;
  projectId: string | null | undefined;
}): Promise<TAppConnectionConfiguration> => {
  if (!encryptedConfiguration) return undefined;

  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey(
    projectId
      ? { type: KmsDataKey.SecretManager, projectId }
      : {
          type: KmsDataKey.Organization,
          orgId
        }
  );

  const decryptedPlainTextBlob = decryptor({
    cipherTextBlob: encryptedConfiguration
  });

  return JSON.parse(decryptedPlainTextBlob.toString()) as TAppConnectionConfiguration;
};
