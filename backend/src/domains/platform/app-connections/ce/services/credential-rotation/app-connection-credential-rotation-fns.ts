import { AxiosError } from "axios";

import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { getConfig } from "@app/lib/config/env";

import { TCipherPairSource } from "../../models/app-connection-credential-cipher";
import { TAppConnectionCredentialRotationGeneratedCredentials } from "../../models/credential-rotation/app-connection-credential-rotation-types";
import { TRotationTiming } from "../../models/credential-rotation/rotation-schedule";

export const rotationTiming = (): TRotationTiming => {
  const { isRotationDevelopmentMode, isTestMode } = getConfig();
  return { isDevelopmentMode: Boolean(isRotationDevelopmentMode), isTestMode: Boolean(isTestMode) };
};

export const encryptCredentialRotationGeneratedCredentials = async ({
  orgId,
  projectId,
  generatedCredentials,
  kmsDataKeyService
}: {
  orgId: string;
  projectId: string | null | undefined;
  generatedCredentials: TAppConnectionCredentialRotationGeneratedCredentials;
  kmsDataKeyService: TCipherPairSource;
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

  const { cipherTextBlob } = encryptor({
    plainText: Buffer.from(JSON.stringify(generatedCredentials))
  });

  return cipherTextBlob;
};

export const decryptCredentialRotationGeneratedCredentials = async ({
  orgId,
  projectId,
  encryptedGeneratedCredentials,
  kmsDataKeyService
}: {
  orgId: string;
  projectId: string | null | undefined;
  encryptedGeneratedCredentials: Buffer;
  kmsDataKeyService: TCipherPairSource;
}) => {
  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey(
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

  const decryptedPlainTextBlob = decryptor({
    cipherTextBlob: encryptedGeneratedCredentials
  });

  return JSON.parse(decryptedPlainTextBlob.toString()) as TAppConnectionCredentialRotationGeneratedCredentials;
};

export const encryptStrategyConfig = async ({
  orgId,
  projectId,
  config,
  kmsDataKeyService
}: {
  orgId: string;
  projectId: string | null | undefined;
  config: Record<string, unknown>;
  kmsDataKeyService: TCipherPairSource;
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

  const { cipherTextBlob } = encryptor({
    plainText: Buffer.from(JSON.stringify(config))
  });

  return cipherTextBlob;
};

export const decryptStrategyConfig = async <T>({
  orgId,
  projectId,
  encryptedStrategyConfig,
  kmsDataKeyService
}: {
  orgId: string;
  projectId: string | null | undefined;
  encryptedStrategyConfig: Buffer;
  kmsDataKeyService: TCipherPairSource;
}) => {
  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey(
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

  const decryptedPlainTextBlob = decryptor({
    cipherTextBlob: encryptedStrategyConfig
  });

  return JSON.parse(decryptedPlainTextBlob.toString()) as T;
};

export const encryptRotationMessage = async ({
  orgId,
  projectId,
  message,
  kmsDataKeyService
}: {
  orgId: string;
  projectId: string | null | undefined;
  message: string;
  kmsDataKeyService: TCipherPairSource;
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

  const { cipherTextBlob } = encryptor({
    plainText: Buffer.from(message)
  });

  return cipherTextBlob;
};

export const decryptRotationMessage = async ({
  orgId,
  projectId,
  encryptedLastRotationMessage,
  kmsDataKeyService
}: {
  orgId: string;
  projectId: string | null | undefined;
  encryptedLastRotationMessage: Buffer;
  kmsDataKeyService: TCipherPairSource;
}) => {
  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey(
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

  const decryptedPlainTextBlob = decryptor({
    cipherTextBlob: encryptedLastRotationMessage
  });

  return decryptedPlainTextBlob.toString();
};

const MAX_MESSAGE_LENGTH = 1024;

export const parseRotationErrorMessage = (err: unknown): string => {
  let errorMessage = "Infisical encountered an issue while rotating credentials: ";

  if (err instanceof AxiosError) {
    errorMessage += err?.response?.data
      ? JSON.stringify(err?.response?.data)
      : (err?.message ?? "An unknown error occurred.");
  } else {
    errorMessage += (err as Error)?.message || "An unknown error occurred.";
  }

  return errorMessage.length <= MAX_MESSAGE_LENGTH
    ? errorMessage
    : `${errorMessage.substring(0, MAX_MESSAGE_LENGTH - 3)}...`;
};

export const getCredentialRotationJobOptions = ({
  id,
  nextRotationAt
}: {
  id: string;
  nextRotationAt: Date | null;
}) => {
  const appCfg = getConfig();

  return {
    jobId: `app-connection-credential-rotation-rotate-${id}`,
    attempts: appCfg.isRotationDevelopmentMode ? 1 : 5,
    removeOnFail: true,
    removeOnComplete: true,
    backoff: {
      type: "exponential" as const,
      delay: 1000
    },
    delay: nextRotationAt ? Number(nextRotationAt) - Date.now() : undefined
  };
};
