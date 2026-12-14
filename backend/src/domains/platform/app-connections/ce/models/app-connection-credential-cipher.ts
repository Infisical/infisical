import { TKmsDataKeyTransaction } from "@app/domains/platform/kms-core/ce/module";

import { TAppConnection, TAppConnectionConfiguration } from "./app-connection-types";
import { ConnectionScope } from "./connection-scope";

export type TCipherPairSource = Pick<TKmsDataKeyTransaction, "createCipherPairWithDataKey">;

export const encryptAppConnectionCredentials = async ({
  scope,
  credentials,
  kmsDataKeyService
}: {
  scope: ConnectionScope;
  credentials: TAppConnection["credentials"];
  kmsDataKeyService: TCipherPairSource;
}) => {
  const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey(scope.dataKey());

  const { cipherTextBlob: encryptedCredentialsBlob } = encryptor({
    plainText: Buffer.from(JSON.stringify(credentials))
  });

  return encryptedCredentialsBlob;
};

export const decryptAppConnectionCredentials = async ({
  scope,
  encryptedCredentials,
  kmsDataKeyService
}: {
  scope: ConnectionScope;
  encryptedCredentials: Buffer;
  kmsDataKeyService: TCipherPairSource;
}) => {
  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey(scope.dataKey());

  const decryptedPlainTextBlob = decryptor({
    cipherTextBlob: encryptedCredentials
  });

  return JSON.parse(decryptedPlainTextBlob.toString()) as TAppConnection["credentials"];
};

export const encryptAppConnectionConfiguration = async ({
  scope,
  configuration,
  kmsDataKeyService
}: {
  scope: ConnectionScope;
  configuration: TAppConnectionConfiguration;
  kmsDataKeyService: TCipherPairSource;
}) => {
  if (!configuration) return null;

  const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey(scope.dataKey());

  const { cipherTextBlob: encryptedConfigurationBlob } = encryptor({
    plainText: Buffer.from(JSON.stringify(configuration))
  });

  return encryptedConfigurationBlob;
};

export const decryptAppConnectionConfiguration = async ({
  scope,
  encryptedConfiguration,
  kmsDataKeyService
}: {
  scope: ConnectionScope;
  encryptedConfiguration: Buffer | null | undefined;
  kmsDataKeyService: TCipherPairSource;
}): Promise<TAppConnectionConfiguration> => {
  if (!encryptedConfiguration) return undefined;

  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey(scope.dataKey());

  const decryptedPlainTextBlob = decryptor({
    cipherTextBlob: encryptedConfiguration
  });

  return JSON.parse(decryptedPlainTextBlob.toString()) as TAppConnectionConfiguration;
};
