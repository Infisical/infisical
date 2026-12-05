import { AxiosError } from "axios";

import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TQueueOptions } from "@app/queue/queue-service";

import { AUTH0_CLIENT_SECRET_ROTATION_LIST_OPTION } from "./auth0-client-secret";
import { AWS_IAM_USER_SECRET_ROTATION_LIST_OPTION } from "./aws-iam-user-secret";
import { AZURE_CLIENT_SECRET_ROTATION_LIST_OPTION } from "./azure-client-secret";
import { CLICKHOUSE_CREDENTIALS_ROTATION_LIST_OPTION, TClickHouseCredentialsRotation } from "./clickhouse-credentials";
import { CLOUDFLARE_API_TOKEN_ROTATION_LIST_OPTION } from "./cloudflare-api-token";
import { CLOUDFLARE_R2_ACCESS_KEY_ROTATION_LIST_OPTION } from "./cloudflare-r2-access-key";
import { CONVEX_ACCESS_KEY_ROTATION_LIST_OPTION } from "./convex-access-key";
import { DATABRICKS_SERVICE_PRINCIPAL_SECRET_ROTATION_LIST_OPTION } from "./databricks-service-principal-secret";
import { DATADOG_API_KEY_ROTATION_LIST_OPTION } from "./datadog-api-key";
import {
  DATADOG_APPLICATION_KEY_SECRET_ROTATION_LIST_OPTION,
  TDatadogApplicationKeySecretRotation
} from "./datadog-application-key-secret";
import { DBT_SERVICE_TOKEN_ROTATION_LIST_OPTION } from "./dbt-service-token";
import { FIREWORKS_API_KEY_ROTATION_LIST_OPTION } from "./fireworks-api-key";
import { GCP_SERVICE_ACCOUNT_KEY_ROTATION_LIST_OPTION, TGcpServiceAccountKeyRotation } from "./gcp-service-account-key";
import {
  GITLAB_GROUP_ACCESS_TOKEN_ROTATION_LIST_OPTION,
  TGitLabGroupAccessTokenRotation
} from "./gitlab-group-access-token";
import {
  GITLAB_SERVICE_ACCOUNT_TOKEN_ROTATION_LIST_OPTION,
  TGitLabServiceAccountTokenRotation
} from "./gitlab-service-account-token";
import {
  HCP_TERRAFORM_TEAM_TOKEN_ROTATION_LIST_OPTION,
  THcpTerraformTeamTokenRotation
} from "./hcp-terraform-team-token";
import { HP_ILO_ROTATION_LIST_OPTION, THpIloRotation } from "./hp-ilo-rotation";
import { LDAP_PASSWORD_ROTATION_LIST_OPTION, TLdapPasswordRotation } from "./ldap-password";
import { LITELLM_API_KEY_ROTATION_LIST_OPTION } from "./litellm-api-key";
import { MONGODB_CREDENTIALS_ROTATION_LIST_OPTION, TMongoDBCredentialsRotation } from "./mongodb-credentials";
import { MSSQL_CREDENTIALS_ROTATION_LIST_OPTION } from "./mssql-credentials";
import { MYSQL_CREDENTIALS_ROTATION_LIST_OPTION } from "./mysql-credentials";
import { OKTA_CLIENT_SECRET_ROTATION_LIST_OPTION } from "./okta-client-secret";
import { OPEN_ROUTER_API_KEY_ROTATION_LIST_OPTION, TOpenRouterApiKeyRotation } from "./open-router-api-key";
import { OPENAI_SERVICE_ACCOUNT_ROTATION_LIST_OPTION, TOpenAIServiceAccountRotation } from "./openai-service-account";
import { ORACLEDB_CREDENTIALS_ROTATION_LIST_OPTION } from "./oracledb-credentials";
import { POSTGRES_CREDENTIALS_ROTATION_LIST_OPTION } from "./postgres-credentials";
import { REDIS_CREDENTIALS_ROTATION_LIST_OPTION } from "./redis-credentials";
import { SALESFORCE_OAUTH_CREDENTIALS_ROTATION_LIST_OPTION } from "./salesforce-oauth-credentials";
import { TSecretRotationV2DALFactory } from "./secret-rotation-v2-dal";
import { SecretRotation, SecretRotationStatus } from "./secret-rotation-v2-enums";
import { getSecretRotationConnectionApps } from "./secret-rotation-v2-maps";
import { TSecretRotationV2ServiceFactory, TSecretRotationV2ServiceFactoryDep } from "./secret-rotation-v2-service";
import {
  TSecretRotationRotateSecretsJobPayload,
  TSecretRotationV2,
  TSecretRotationV2GeneratedCredentials,
  TSecretRotationV2ListItem,
  TSecretRotationV2Raw,
  TUpdateSecretRotationV2DTO
} from "./secret-rotation-v2-types";
import { SNOWFLAKE_USER_KEY_PAIR_ROTATION_LIST_OPTION, TSnowflakeUserKeyPairRotation } from "./snowflake-user-key-pair";
import { STRIPE_API_KEY_ROTATION_LIST_OPTION } from "./stripe-api-key";
import { SUPABASE_API_KEY_ROTATION_LIST_OPTION, TSupabaseApiKeyRotation } from "./supabase-api-key";
import {
  TUnixLinuxLocalAccountRotation,
  UNIX_LINUX_LOCAL_ACCOUNT_ROTATION_LIST_OPTION
} from "./unix-linux-local-account-rotation";
import {
  TWindowsLocalAccountRotation,
  WINDOWS_LOCAL_ACCOUNT_ROTATION_LIST_OPTION
} from "./windows-local-account-rotation";

const SECRET_ROTATION_LIST_OPTIONS: Record<SecretRotation, TSecretRotationV2ListItem> = {
  [SecretRotation.PostgresCredentials]: POSTGRES_CREDENTIALS_ROTATION_LIST_OPTION,
  [SecretRotation.MsSqlCredentials]: MSSQL_CREDENTIALS_ROTATION_LIST_OPTION,
  [SecretRotation.MySqlCredentials]: MYSQL_CREDENTIALS_ROTATION_LIST_OPTION,
  [SecretRotation.OracleDBCredentials]: ORACLEDB_CREDENTIALS_ROTATION_LIST_OPTION,
  [SecretRotation.Auth0ClientSecret]: AUTH0_CLIENT_SECRET_ROTATION_LIST_OPTION,
  [SecretRotation.AzureClientSecret]: AZURE_CLIENT_SECRET_ROTATION_LIST_OPTION,
  [SecretRotation.AwsIamUserSecret]: AWS_IAM_USER_SECRET_ROTATION_LIST_OPTION,
  [SecretRotation.LdapPassword]: LDAP_PASSWORD_ROTATION_LIST_OPTION,
  [SecretRotation.OktaClientSecret]: OKTA_CLIENT_SECRET_ROTATION_LIST_OPTION,
  [SecretRotation.RedisCredentials]: REDIS_CREDENTIALS_ROTATION_LIST_OPTION,
  [SecretRotation.MongoDBCredentials]: MONGODB_CREDENTIALS_ROTATION_LIST_OPTION,
  [SecretRotation.DatabricksServicePrincipalSecret]: DATABRICKS_SERVICE_PRINCIPAL_SECRET_ROTATION_LIST_OPTION,
  [SecretRotation.UnixLinuxLocalAccount]: UNIX_LINUX_LOCAL_ACCOUNT_ROTATION_LIST_OPTION,
  [SecretRotation.DbtServiceToken]: DBT_SERVICE_TOKEN_ROTATION_LIST_OPTION,
  [SecretRotation.WindowsLocalAccount]: WINDOWS_LOCAL_ACCOUNT_ROTATION_LIST_OPTION,
  [SecretRotation.OpenRouterApiKey]: OPEN_ROUTER_API_KEY_ROTATION_LIST_OPTION,
  [SecretRotation.LiteLLMApiKey]: LITELLM_API_KEY_ROTATION_LIST_OPTION,
  [SecretRotation.OpenAIServiceAccount]: OPENAI_SERVICE_ACCOUNT_ROTATION_LIST_OPTION,
  [SecretRotation.HpIloLocalAccount]: HP_ILO_ROTATION_LIST_OPTION,
  [SecretRotation.SupabaseApiKey]: SUPABASE_API_KEY_ROTATION_LIST_OPTION,
  [SecretRotation.SalesforceOauthCredentials]: SALESFORCE_OAUTH_CREDENTIALS_ROTATION_LIST_OPTION,
  [SecretRotation.DatadogApplicationKeySecret]: DATADOG_APPLICATION_KEY_SECRET_ROTATION_LIST_OPTION,
  [SecretRotation.DatadogApiKey]: DATADOG_API_KEY_ROTATION_LIST_OPTION,
  [SecretRotation.ConvexAccessKey]: CONVEX_ACCESS_KEY_ROTATION_LIST_OPTION,
  [SecretRotation.FireworksApiKey]: FIREWORKS_API_KEY_ROTATION_LIST_OPTION,
  [SecretRotation.SnowflakeUserKeyPair]: SNOWFLAKE_USER_KEY_PAIR_ROTATION_LIST_OPTION,
  [SecretRotation.CloudflareApiToken]: CLOUDFLARE_API_TOKEN_ROTATION_LIST_OPTION,
  [SecretRotation.CloudflareR2AccessKey]: CLOUDFLARE_R2_ACCESS_KEY_ROTATION_LIST_OPTION,
  [SecretRotation.StripeApiKey]: STRIPE_API_KEY_ROTATION_LIST_OPTION,
  [SecretRotation.GcpServiceAccountKey]: GCP_SERVICE_ACCOUNT_KEY_ROTATION_LIST_OPTION,
  [SecretRotation.ClickHouseCredentials]: CLICKHOUSE_CREDENTIALS_ROTATION_LIST_OPTION,
  [SecretRotation.GitLabServiceAccountToken]: GITLAB_SERVICE_ACCOUNT_TOKEN_ROTATION_LIST_OPTION,
  [SecretRotation.GitLabGroupAccessToken]: GITLAB_GROUP_ACCESS_TOKEN_ROTATION_LIST_OPTION,
  [SecretRotation.HcpTerraformTeamToken]: HCP_TERRAFORM_TEAM_TOKEN_ROTATION_LIST_OPTION
};

export const listSecretRotationOptions = () => {
  return Object.values(SECRET_ROTATION_LIST_OPTIONS)
    .map((option) => {
      const additionalConnections = getSecretRotationConnectionApps(option.type).filter(
        (app) => app !== option.connection
      );
      return additionalConnections.length ? { ...option, additionalConnections } : option;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
};

const getNextUTCDayInterval = ({ hours, minutes }: TSecretRotationV2["rotateAtUtc"] = { hours: 0, minutes: 0 }) => {
  const now = new Date();

  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1, // Add 1 day to get tomorrow
      hours,
      minutes,
      0,
      0
    )
  );
};

const getNextUTCMinuteInterval = ({ minutes }: TSecretRotationV2["rotateAtUtc"] = { hours: 0, minutes: 0 }) => {
  const now = new Date();
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      now.getUTCHours(),
      now.getUTCMinutes() + 1, // Add 1 minute to get the next minute
      minutes, // use minutes as seconds in dev
      0
    )
  );
};

export const getNextUtcRotationInterval = (rotateAtUtc?: TSecretRotationV2["rotateAtUtc"]) => {
  const appCfg = getConfig();

  if (appCfg.isRotationDevelopmentMode) {
    if (appCfg.isTestMode) {
      // if its test mode, it should always rotate
      return new Date(Date.now() + 365 * 24 * 60 * 60 * 1000); // Current time + 1 year
    }
    return getNextUTCMinuteInterval(rotateAtUtc);
  }

  return getNextUTCDayInterval(rotateAtUtc);
};

export const encryptSecretRotationCredentials = async ({
  projectId,
  generatedCredentials,
  kmsDataKeyService
}: {
  projectId: string;
  generatedCredentials: TSecretRotationV2GeneratedCredentials;
  kmsDataKeyService: TSecretRotationV2ServiceFactoryDep["kmsDataKeyService"];
}) => {
  const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
    type: KmsDataKey.SecretManager,
    projectId
  });

  const { cipherTextBlob: encryptedCredentialsBlob } = encryptor({
    plainText: Buffer.from(JSON.stringify(generatedCredentials))
  });

  return encryptedCredentialsBlob;
};

export const decryptSecretRotationCredentials = async ({
  projectId,
  encryptedGeneratedCredentials,
  kmsDataKeyService
}: {
  projectId: string;
  encryptedGeneratedCredentials: Buffer;
  kmsDataKeyService: TSecretRotationV2ServiceFactoryDep["kmsDataKeyService"];
}) => {
  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
    type: KmsDataKey.SecretManager,
    projectId
  });

  const decryptedPlainTextBlob = decryptor({
    cipherTextBlob: encryptedGeneratedCredentials
  });

  return JSON.parse(decryptedPlainTextBlob.toString()) as TSecretRotationV2GeneratedCredentials;
};

export const getSecretRotationRotateSecretJobOptions = ({
  id,
  nextRotationAt
}: Pick<TSecretRotationV2Raw, "id" | "nextRotationAt">): TQueueOptions => {
  const appCfg = getConfig();

  return {
    jobId: `secret-rotation-v2-rotate-${id}`,
    attempts: appCfg.isRotationDevelopmentMode ? 1 : 5,
    removeOnFail: true,
    removeOnComplete: true,
    backoff: {
      type: "exponential",
      delay: 1000
    },
    delay: nextRotationAt ? Number(nextRotationAt) - Date.now() : undefined
  };
};

export const calculateNextRotationAt = ({
  rotateAtUtc,
  isAutoRotationEnabled,
  rotationInterval,
  rotationStatus,
  isManualRotation,
  ...params
}: Pick<
  TSecretRotationV2,
  "isAutoRotationEnabled" | "lastRotatedAt" | "rotateAtUtc" | "rotationInterval" | "rotationStatus"
> & { isManualRotation: boolean }) => {
  if (!isAutoRotationEnabled) return null;

  if (rotationStatus === SecretRotationStatus.Failed) {
    return getNextUtcRotationInterval(rotateAtUtc);
  }

  const lastRotatedAt = new Date(params.lastRotatedAt);

  const appCfg = getConfig();

  if (appCfg.isRotationDevelopmentMode) {
    // treat interval as minute
    const nextRotation = new Date(lastRotatedAt.getTime() + rotationInterval * 60 * 1000);

    // in development mode we use rotateAtUtc.minutes as seconds
    nextRotation.setUTCSeconds(rotateAtUtc.minutes);
    nextRotation.setUTCMilliseconds(0);

    // If creation/manual rotation seconds are after the configured seconds we pad an additional minute
    // to ensure a full interval has elapsed before rotation
    if (isManualRotation && lastRotatedAt.getUTCSeconds() >= rotateAtUtc.minutes) {
      nextRotation.setUTCMinutes(nextRotation.getUTCMinutes() + 1);
    }

    return nextRotation;
  }

  // production mode - rotationInterval = days

  const nextRotation = new Date(lastRotatedAt);

  nextRotation.setUTCHours(rotateAtUtc.hours);
  nextRotation.setUTCMinutes(rotateAtUtc.minutes);
  nextRotation.setUTCSeconds(0);
  nextRotation.setUTCMilliseconds(0);

  // If creation/manual rotation was after the daily rotation time,
  // we need pad an additional day to ensure full rotation interval
  if (
    isManualRotation &&
    (lastRotatedAt.getUTCHours() > rotateAtUtc.hours ||
      (lastRotatedAt.getUTCHours() === rotateAtUtc.hours && lastRotatedAt.getUTCMinutes() >= rotateAtUtc.minutes))
  ) {
    nextRotation.setUTCDate(nextRotation.getUTCDate() + rotationInterval + 1);
  } else {
    nextRotation.setUTCDate(nextRotation.getUTCDate() + rotationInterval);
  }

  return nextRotation;
};

export const expandSecretRotation = async (
  { encryptedLastRotationMessage, ...secretRotation }: TSecretRotationV2Raw,
  kmsDataKeyService: TSecretRotationV2ServiceFactoryDep["kmsDataKeyService"]
) => {
  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
    type: KmsDataKey.SecretManager,
    projectId: secretRotation.projectId
  });

  const lastRotationMessage = encryptedLastRotationMessage
    ? decryptor({
        cipherTextBlob: encryptedLastRotationMessage
      }).toString()
    : null;

  return {
    ...secretRotation,
    lastRotationMessage
  } as TSecretRotationV2;
};

const MAX_MESSAGE_LENGTH = 1024;

export const parseRotationErrorMessage = (err: unknown): string => {
  let errorMessage = `Infisical encountered an issue while generating credentials with the configured inputs: `;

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

export const getWebhookSanitizedErrorMessage = (err: unknown): string => {
  let errorCategory = null;

  if (err instanceof AxiosError) {
    const status = err?.response?.status;
    if (status === 401 || status === 403) {
      errorCategory = "an authentication/authorization error";
    } else if (status === 404) {
      errorCategory = "a not found error";
    } else if (status === 429) {
      errorCategory = "a rate limit error";
    } else if (err.code === "ECONNREFUSED" || err.code === "ECONNRESET" || err.code === "ETIMEDOUT") {
      errorCategory = "a connection error";
    } else {
      errorCategory = `an HTTP error (status ${status ?? "unknown"})`;
    }
  } else if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (msg.includes("timeout") || msg.includes("etimedout")) {
      errorCategory = "a timeout error";
    } else if (msg.includes("econnrefused") || msg.includes("econnreset") || msg.includes("connect")) {
      errorCategory = "a connection error";
    } else if (msg.includes("authentication") || msg.includes("unauthorized") || msg.includes("permission")) {
      errorCategory = "an authentication/authorization error";
    }
  }

  return errorCategory
    ? `Credential rotation failed due to ${errorCategory}. Check the rotation status in the dashboard for more details.`
    : `Credential rotation failed. Check the rotation status in the dashboard for more details.`;
};

function haveUnequalProperties<T>(obj1: T, obj2: T, properties: (keyof T)[]): boolean {
  return properties.some((prop) => obj1[prop] !== obj2[prop]);
}

export const throwOnImmutableParameterUpdate = (
  updatePayload: TUpdateSecretRotationV2DTO,
  secretRotation: TSecretRotationV2Raw
) => {
  if (!updatePayload.parameters) return;

  switch (updatePayload.type) {
    case SecretRotation.LdapPassword:
      if (
        haveUnequalProperties(
          updatePayload.parameters as TLdapPasswordRotation["parameters"],
          secretRotation.parameters as TLdapPasswordRotation["parameters"],
          ["rotationMethod", "dn"]
        )
      ) {
        throw new BadRequestError({ message: "Cannot update rotation method or DN" });
      }
      break;
    case SecretRotation.UnixLinuxLocalAccount:
      if (
        haveUnequalProperties(
          updatePayload.parameters as TUnixLinuxLocalAccountRotation["parameters"],
          secretRotation.parameters as TUnixLinuxLocalAccountRotation["parameters"],
          ["rotationMethod", "username"]
        )
      ) {
        throw new BadRequestError({ message: "Cannot update rotation method or username" });
      }
      break;
    case SecretRotation.WindowsLocalAccount:
      if (
        haveUnequalProperties(
          updatePayload.parameters as TWindowsLocalAccountRotation["parameters"],
          secretRotation.parameters as TWindowsLocalAccountRotation["parameters"],
          ["rotationMethod", "username"]
        )
      ) {
        throw new BadRequestError({ message: "Cannot update rotation method or username" });
      }
      break;
    case SecretRotation.HpIloLocalAccount:
      if (
        haveUnequalProperties(
          updatePayload.parameters as THpIloRotation["parameters"],
          secretRotation.parameters as THpIloRotation["parameters"],
          ["rotationMethod", "username"]
        )
      ) {
        throw new BadRequestError({ message: "Cannot update rotation method or username" });
      }
      break;
    case SecretRotation.SupabaseApiKey:
      if (
        haveUnequalProperties(
          updatePayload.parameters as TSupabaseApiKeyRotation["parameters"],
          secretRotation.parameters as TSupabaseApiKeyRotation["parameters"],
          ["projectRef", "keyType"]
        )
      ) {
        throw new BadRequestError({ message: "Cannot update project reference or key type" });
      }
      break;
    case SecretRotation.DatadogApplicationKeySecret:
      if (
        haveUnequalProperties(
          updatePayload.parameters as TDatadogApplicationKeySecretRotation["parameters"],
          secretRotation.parameters as TDatadogApplicationKeySecretRotation["parameters"],
          ["serviceAccountId"]
        )
      ) {
        throw new BadRequestError({ message: "Cannot update service account ID" });
      }
      break;
    case SecretRotation.OpenAIServiceAccount:
      if (
        haveUnequalProperties(
          updatePayload.parameters as TOpenAIServiceAccountRotation["parameters"],
          secretRotation.parameters as TOpenAIServiceAccountRotation["parameters"],
          ["projectId"]
        )
      ) {
        throw new BadRequestError({ message: "Cannot update project ID" });
      }
      break;
    case SecretRotation.OpenRouterApiKey:
      if (
        haveUnequalProperties(
          updatePayload.parameters as TOpenRouterApiKeyRotation["parameters"],
          secretRotation.parameters as TOpenRouterApiKeyRotation["parameters"],
          ["workspaceId"]
        )
      ) {
        throw new BadRequestError({
          message:
            "Cannot update the OpenRouter workspace of an existing rotation. Create a new rotation to use a different workspace."
        });
      }
      break;
    case SecretRotation.SnowflakeUserKeyPair:
      if (
        haveUnequalProperties(
          updatePayload.parameters as TSnowflakeUserKeyPairRotation["parameters"],
          secretRotation.parameters as TSnowflakeUserKeyPairRotation["parameters"],
          ["username"]
        )
      ) {
        throw new BadRequestError({ message: "Cannot update username" });
      }
      break;
    case SecretRotation.GcpServiceAccountKey:
      if (
        haveUnequalProperties(
          updatePayload.parameters as TGcpServiceAccountKeyRotation["parameters"],
          secretRotation.parameters as TGcpServiceAccountKeyRotation["parameters"],
          ["serviceAccountEmail"]
        )
      ) {
        throw new BadRequestError({ message: "Cannot update service account email" });
      }
      break;
    case SecretRotation.GitLabServiceAccountToken:
      if (
        haveUnequalProperties(
          updatePayload.parameters as TGitLabServiceAccountTokenRotation["parameters"],
          secretRotation.parameters as TGitLabServiceAccountTokenRotation["parameters"],
          ["groupId", "serviceAccountId"]
        )
      ) {
        throw new BadRequestError({
          message:
            "Cannot update the GitLab group or service account of an existing rotation. Create a new rotation to rotate tokens for a different service account."
        });
      }
      break;
    case SecretRotation.GitLabGroupAccessToken:
      if (
        haveUnequalProperties(
          updatePayload.parameters as TGitLabGroupAccessTokenRotation["parameters"],
          secretRotation.parameters as TGitLabGroupAccessTokenRotation["parameters"],
          ["groupId"]
        )
      ) {
        throw new BadRequestError({
          message:
            "Cannot update the GitLab group of an existing rotation. Create a new rotation to rotate tokens for a different group."
        });
      }
      break;
    case SecretRotation.HcpTerraformTeamToken:
      if (
        haveUnequalProperties(
          updatePayload.parameters as THcpTerraformTeamTokenRotation["parameters"],
          secretRotation.parameters as THcpTerraformTeamTokenRotation["parameters"],
          ["organizationName", "teamId"]
        )
      ) {
        throw new BadRequestError({
          message:
            "Cannot update the HCP Terraform organization or team of an existing rotation. Create a new rotation to rotate tokens for a different team."
        });
      }
      break;
    case SecretRotation.MongoDBCredentials:
    case SecretRotation.ClickHouseCredentials:
      if (
        haveUnequalProperties(
          updatePayload.parameters as (TMongoDBCredentialsRotation | TClickHouseCredentialsRotation)["parameters"],
          secretRotation.parameters as (TMongoDBCredentialsRotation | TClickHouseCredentialsRotation)["parameters"],
          ["username1", "username2"]
        )
      ) {
        throw new BadRequestError({ message: "Cannot update usernames" });
      }
      break;
    default:
    // do nothing
  }
};

export const rotateSecretsFns = async ({
  job,
  secretRotationV2DAL,
  secretRotationV2Service
}: {
  job: {
    data: TSecretRotationRotateSecretsJobPayload;
    id: string;
    retryCount: number;
    retryLimit: number;
  };
  secretRotationV2DAL: Pick<TSecretRotationV2DALFactory, "findById">;
  secretRotationV2Service: Pick<TSecretRotationV2ServiceFactory, "rotateGeneratedCredentials">;
}) => {
  const { rotationId, queuedAt, isManualRotation } = job.data;
  const { retryCount, retryLimit } = job;

  const logDetails = `[rotationId=${rotationId}] [jobId=${job.id}] retryCount=[${retryCount}/${retryLimit}]`;

  try {
    const secretRotation = await secretRotationV2DAL.findById(rotationId);

    if (!secretRotation) {
      // skip rather than throw, so it doesn't retry-storm when a rotation is deleted.
      logger.info(`secretRotationV2Queue: rotation ${rotationId} not found (deleted?), skipping ${logDetails}`);
      return;
    }

    if (!secretRotation.isAutoRotationEnabled) {
      logger.info(`secretRotationV2Queue: Skipping Rotation - Auto-Rotation Disabled Since Queue ${logDetails}`);
    }

    if (new Date(secretRotation.lastRotatedAt).getTime() >= new Date(queuedAt).getTime()) {
      // rotated since being queued, skip rotation
      logger.info(`secretRotationV2Queue: Skipping Rotation - Rotated Since Queue ${logDetails}`);
      return;
    }

    await secretRotationV2Service.rotateGeneratedCredentials(secretRotation, {
      jobId: job.id,
      shouldSendNotification: true,
      isFinalAttempt: retryCount === retryLimit,
      isManualRotation
    });

    logger.info(`secretRotationV2Queue: Secrets Rotated ${logDetails}`);
  } catch (error) {
    logger.error(error, `secretRotationV2Queue: Failed to Rotate Secrets ${logDetails}`);
    throw error;
  }
};
