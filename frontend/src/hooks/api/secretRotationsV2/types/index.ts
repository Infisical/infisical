import { SecretRotation } from "@app/hooks/api/secretRotationsV2";
import {
  TAuth0ClientSecretRotation,
  TAuth0ClientSecretRotationGeneratedCredentialsResponse,
  TAuth0ClientSecretRotationOption
} from "@app/hooks/api/secretRotationsV2/types/auth0-client-secret-rotation";
import {
  TAwsIamUserSecretRotation,
  TAwsIamUserSecretRotationGeneratedCredentialsResponse,
  TAwsIamUserSecretRotationOption
} from "@app/hooks/api/secretRotationsV2/types/aws-iam-user-secret-rotation";
import {
  TAzureClientSecretRotation,
  TAzureClientSecretRotationGeneratedCredentialsResponse,
  TAzureClientSecretRotationOption
} from "@app/hooks/api/secretRotationsV2/types/azure-client-secret-rotation";
import {
  TDatabricksServicePrincipalSecretRotation,
  TDatabricksServicePrincipalSecretRotationGeneratedCredentialsResponse,
  TDatabricksServicePrincipalSecretRotationOption
} from "@app/hooks/api/secretRotationsV2/types/databricks-service-principal-secret-rotation";
import {
  TLdapPasswordRotation,
  TLdapPasswordRotationGeneratedCredentialsResponse,
  TLdapPasswordRotationOption
} from "@app/hooks/api/secretRotationsV2/types/ldap-password-rotation";
import {
  TMsSqlCredentialsRotation,
  TMsSqlCredentialsRotationGeneratedCredentialsResponse
} from "@app/hooks/api/secretRotationsV2/types/mssql-credentials-rotation";
import {
  TPostgresCredentialsRotation,
  TPostgresCredentialsRotationGeneratedCredentialsResponse
} from "@app/hooks/api/secretRotationsV2/types/postgres-credentials-rotation";
import { TSqlCredentialsRotationOption } from "@app/hooks/api/secretRotationsV2/types/shared";
import { SecretV3RawSanitized } from "@app/hooks/api/secrets/types";
import { DiscriminativePick } from "@app/types";

import {
  TClickHouseCredentialsRotation,
  TClickHouseCredentialsRotationGeneratedCredentialsResponse,
  TClickHouseCredentialsRotationOption
} from "./clickhouse-credentials-rotation";
import {
  TCloudflareApiTokenRotation,
  TCloudflareApiTokenRotationGeneratedCredentialsResponse,
  TCloudflareApiTokenRotationOption
} from "./cloudflare-api-token-rotation";
import {
  TCloudflareR2AccessKeyRotation,
  TCloudflareR2AccessKeyRotationGeneratedCredentialsResponse,
  TCloudflareR2AccessKeyRotationOption
} from "./cloudflare-r2-access-key-rotation";
import {
  TConvexAccessKeyRotation,
  TConvexAccessKeyRotationGeneratedCredentialsResponse,
  TConvexAccessKeyRotationOption
} from "./convex-access-key-rotation";
import {
  TDatadogApiKeyRotation,
  TDatadogApiKeyRotationGeneratedCredentialsResponse,
  TDatadogApiKeyRotationOption
} from "./datadog-api-key-rotation";
import {
  TDatadogApplicationKeySecretRotation,
  TDatadogApplicationKeySecretRotationGeneratedCredentialsResponse,
  TDatadogApplicationKeySecretRotationOption
} from "./datadog-application-key-secret-rotation";
import {
  TDbtServiceTokenRotation,
  TDbtServiceTokenRotationGeneratedCredentialsResponse,
  TDbtServiceTokenRotationOption
} from "./dbt-service-token-rotation";
import {
  TFireworksApiKeyRotation,
  TFireworksApiKeyRotationGeneratedCredentialsResponse,
  TFireworksApiKeyRotationOption
} from "./fireworks-api-key-rotation";
import {
  TGcpServiceAccountKeyRotation,
  TGcpServiceAccountKeyRotationGeneratedCredentialsResponse,
  TGcpServiceAccountKeyRotationOption
} from "./gcp-service-account-key-rotation";
import {
  TGitLabGroupAccessTokenRotation,
  TGitLabGroupAccessTokenRotationGeneratedCredentialsResponse,
  TGitLabGroupAccessTokenRotationOption
} from "./gitlab-group-access-token-rotation";
import {
  TGitLabServiceAccountTokenRotation,
  TGitLabServiceAccountTokenRotationGeneratedCredentialsResponse,
  TGitLabServiceAccountTokenRotationOption
} from "./gitlab-service-account-token-rotation";
import {
  THcpTerraformTeamTokenRotation,
  THcpTerraformTeamTokenRotationGeneratedCredentialsResponse,
  THcpTerraformTeamTokenRotationOption
} from "./hcp-terraform-team-token-rotation";
import {
  THpIloRotation,
  THpIloRotationGeneratedCredentialsResponse,
  THpIloRotationOption
} from "./hp-ilo-rotation";
import {
  TLiteLLMApiKeyRotation,
  TLiteLLMApiKeyRotationGeneratedCredentialsResponse,
  TLiteLLMApiKeyRotationOption
} from "./litellm-api-key-rotation";
import {
  TMongoDBCredentialsRotation,
  TMongoDBCredentialsRotationGeneratedCredentialsResponse,
  TMongoDBCredentialsRotationOption
} from "./mongodb-credentials-rotation";
import {
  TMySqlCredentialsRotation,
  TMySqlCredentialsRotationGeneratedCredentialsResponse
} from "./mysql-credentials-rotation";
import {
  TOktaClientSecretRotation,
  TOktaClientSecretRotationGeneratedCredentialsResponse,
  TOktaClientSecretRotationOption
} from "./okta-client-secret-rotation";
import {
  TOpenRouterApiKeyRotation,
  TOpenRouterApiKeyRotationGeneratedCredentialsResponse,
  TOpenRouterApiKeyRotationOption
} from "./open-router-api-key-rotation";
import {
  TOpenAIServiceAccountRotation,
  TOpenAIServiceAccountRotationGeneratedCredentialsResponse,
  TOpenAIServiceAccountRotationOption
} from "./openai-service-account-rotation";
import {
  TOracleDBCredentialsRotation,
  TOracleDBCredentialsRotationGeneratedCredentialsResponse
} from "./oracledb-credentials-rotation";
import {
  TRedisCredentialsRotation,
  TRedisCredentialsRotationGeneratedCredentialsResponse,
  TRedisCredentialsRotationOption
} from "./redis-credentials-rotation";
import {
  TSalesforceOauthCredentialsRotation,
  TSalesforceOauthCredentialsRotationGeneratedCredentialsResponse,
  TSalesforceOauthCredentialsRotationOption
} from "./salesforce-oauth-credentials-rotation";
import {
  TSnowflakeUserKeyPairRotation,
  TSnowflakeUserKeyPairRotationGeneratedCredentialsResponse,
  TSnowflakeUserKeyPairRotationOption
} from "./snowflake-user-key-pair-rotation";
import {
  TStripeApiKeyRotation,
  TStripeApiKeyRotationGeneratedCredentialsResponse,
  TStripeApiKeyRotationOption
} from "./stripe-api-key-rotation";
import {
  TSupabaseApiKeyRotation,
  TSupabaseApiKeyRotationGeneratedCredentialsResponse,
  TSupabaseApiKeyRotationOption
} from "./supabase-api-key-rotation";
import {
  TUnixLinuxLocalAccountRotation,
  TUnixLinuxLocalAccountRotationGeneratedCredentialsResponse,
  TUnixLinuxLocalAccountRotationOption
} from "./unix-linux-local-account-rotation";
import {
  TWindowsLocalAccountRotation,
  TWindowsLocalAccountRotationGeneratedCredentialsResponse,
  TWindowsLocalAccountRotationOption
} from "./windows-local-account-rotation";

export type TSecretRotationV2 = (
  | TPostgresCredentialsRotation
  | TMsSqlCredentialsRotation
  | TMySqlCredentialsRotation
  | TOracleDBCredentialsRotation
  | TAuth0ClientSecretRotation
  | TAzureClientSecretRotation
  | TLdapPasswordRotation
  | TAwsIamUserSecretRotation
  | TOktaClientSecretRotation
  | TRedisCredentialsRotation
  | TMongoDBCredentialsRotation
  | TDatabricksServicePrincipalSecretRotation
  | TUnixLinuxLocalAccountRotation
  | TDbtServiceTokenRotation
  | TWindowsLocalAccountRotation
  | TOpenRouterApiKeyRotation
  | TLiteLLMApiKeyRotation
  | TOpenAIServiceAccountRotation
  | THpIloRotation
  | TSupabaseApiKeyRotation
  | TSalesforceOauthCredentialsRotation
  | TDatadogApplicationKeySecretRotation
  | TDatadogApiKeyRotation
  | TConvexAccessKeyRotation
  | TFireworksApiKeyRotation
  | TSnowflakeUserKeyPairRotation
  | TCloudflareApiTokenRotation
  | TCloudflareR2AccessKeyRotation
  | TStripeApiKeyRotation
  | TGcpServiceAccountKeyRotation
  | TClickHouseCredentialsRotation
  | TGitLabServiceAccountTokenRotation
  | TGitLabGroupAccessTokenRotation
  | THcpTerraformTeamTokenRotation
) & {
  secrets: (SecretV3RawSanitized | null)[];
};

export type TSecretRotationV2Option =
  | TSqlCredentialsRotationOption
  | TAuth0ClientSecretRotationOption
  | TAzureClientSecretRotationOption
  | TLdapPasswordRotationOption
  | TAwsIamUserSecretRotationOption
  | TOktaClientSecretRotationOption
  | TRedisCredentialsRotationOption
  | TMongoDBCredentialsRotationOption
  | TDatabricksServicePrincipalSecretRotationOption
  | TUnixLinuxLocalAccountRotationOption
  | TDbtServiceTokenRotationOption
  | TWindowsLocalAccountRotationOption
  | TOpenRouterApiKeyRotationOption
  | TLiteLLMApiKeyRotationOption
  | TOpenAIServiceAccountRotationOption
  | THpIloRotationOption
  | TSupabaseApiKeyRotationOption
  | TSalesforceOauthCredentialsRotationOption
  | TDatadogApplicationKeySecretRotationOption
  | TDatadogApiKeyRotationOption
  | TConvexAccessKeyRotationOption
  | TFireworksApiKeyRotationOption
  | TSnowflakeUserKeyPairRotationOption
  | TCloudflareApiTokenRotationOption
  | TCloudflareR2AccessKeyRotationOption
  | TStripeApiKeyRotationOption
  | TGcpServiceAccountKeyRotationOption
  | TClickHouseCredentialsRotationOption
  | TGitLabServiceAccountTokenRotationOption
  | TGitLabGroupAccessTokenRotationOption
  | THcpTerraformTeamTokenRotationOption;

export type TListSecretRotationV2Options = { secretRotationOptions: TSecretRotationV2Option[] };

export type TSecretRotationV2Response = { secretRotation: TSecretRotationV2 };

export type TViewSecretRotationGeneratedCredentialsResponse =
  | TPostgresCredentialsRotationGeneratedCredentialsResponse
  | TMsSqlCredentialsRotationGeneratedCredentialsResponse
  | TMySqlCredentialsRotationGeneratedCredentialsResponse
  | TOracleDBCredentialsRotationGeneratedCredentialsResponse
  | TAuth0ClientSecretRotationGeneratedCredentialsResponse
  | TAzureClientSecretRotationGeneratedCredentialsResponse
  | TLdapPasswordRotationGeneratedCredentialsResponse
  | TAwsIamUserSecretRotationGeneratedCredentialsResponse
  | TOktaClientSecretRotationGeneratedCredentialsResponse
  | TRedisCredentialsRotationGeneratedCredentialsResponse
  | TMongoDBCredentialsRotationGeneratedCredentialsResponse
  | TDatabricksServicePrincipalSecretRotationGeneratedCredentialsResponse
  | TUnixLinuxLocalAccountRotationGeneratedCredentialsResponse
  | TDbtServiceTokenRotationGeneratedCredentialsResponse
  | TWindowsLocalAccountRotationGeneratedCredentialsResponse
  | TOpenRouterApiKeyRotationGeneratedCredentialsResponse
  | TLiteLLMApiKeyRotationGeneratedCredentialsResponse
  | TOpenAIServiceAccountRotationGeneratedCredentialsResponse
  | THpIloRotationGeneratedCredentialsResponse
  | TSupabaseApiKeyRotationGeneratedCredentialsResponse
  | TSalesforceOauthCredentialsRotationGeneratedCredentialsResponse
  | TDatadogApplicationKeySecretRotationGeneratedCredentialsResponse
  | TDatadogApiKeyRotationGeneratedCredentialsResponse
  | TConvexAccessKeyRotationGeneratedCredentialsResponse
  | TFireworksApiKeyRotationGeneratedCredentialsResponse
  | TSnowflakeUserKeyPairRotationGeneratedCredentialsResponse
  | TCloudflareApiTokenRotationGeneratedCredentialsResponse
  | TCloudflareR2AccessKeyRotationGeneratedCredentialsResponse
  | TStripeApiKeyRotationGeneratedCredentialsResponse
  | TGcpServiceAccountKeyRotationGeneratedCredentialsResponse
  | TClickHouseCredentialsRotationGeneratedCredentialsResponse
  | TGitLabServiceAccountTokenRotationGeneratedCredentialsResponse
  | TGitLabGroupAccessTokenRotationGeneratedCredentialsResponse
  | THcpTerraformTeamTokenRotationGeneratedCredentialsResponse;

export type TCreateSecretRotationV2DTO = DiscriminativePick<
  TSecretRotationV2,
  | "name"
  | "parameters"
  | "secretsMapping"
  | "description"
  | "connectionId"
  | "type"
  | "isAutoRotationEnabled"
  | "rotationInterval"
  | "rotateAtUtc"
> & { environment: string; secretPath: string; projectId: string };

export type TUpdateSecretRotationV2DTO = Partial<
  Omit<TCreateSecretRotationV2DTO, "type" | "secretPath" | "projectId">
> & {
  type: SecretRotation;
  rotationId: string;
  // required for query invalidation
  projectId: string;
  secretPath: string;
};

export type TRotateSecretRotationV2DTO = {
  rotationId: string;
  type: SecretRotation;
  // required for query invalidation
  secretPath: string;
  projectId: string;
};

export type TDeleteSecretRotationV2DTO = TRotateSecretRotationV2DTO & {
  revokeGeneratedCredentials: boolean;
  deleteSecrets: boolean;
};

export type TMoveSecretRotationV2DTO = {
  type: SecretRotation;
  rotationId: string;
  destinationEnvironment: string;
  destinationSecretPath: string;
  overwriteDestination: boolean;
  // required for query invalidation
  projectId: string;
  secretPath: string;
};

export type TViewSecretRotationV2GeneratedCredentialsDTO = {
  rotationId: string;
  type: SecretRotation;
};

export type TSecretRotationOptionMap = {
  [SecretRotation.PostgresCredentials]: TSqlCredentialsRotationOption;
  [SecretRotation.MsSqlCredentials]: TSqlCredentialsRotationOption;
  [SecretRotation.MySqlCredentials]: TSqlCredentialsRotationOption;
  [SecretRotation.OracleDBCredentials]: TSqlCredentialsRotationOption;
  [SecretRotation.Auth0ClientSecret]: TAuth0ClientSecretRotationOption;
  [SecretRotation.AzureClientSecret]: TAzureClientSecretRotationOption;
  [SecretRotation.LdapPassword]: TLdapPasswordRotationOption;
  [SecretRotation.AwsIamUserSecret]: TAwsIamUserSecretRotationOption;
  [SecretRotation.OktaClientSecret]: TOktaClientSecretRotationOption;
  [SecretRotation.RedisCredentials]: TRedisCredentialsRotationOption;
  [SecretRotation.MongoDBCredentials]: TMongoDBCredentialsRotationOption;
  [SecretRotation.DatabricksServicePrincipalSecret]: TDatabricksServicePrincipalSecretRotationOption;
  [SecretRotation.UnixLinuxLocalAccount]: TUnixLinuxLocalAccountRotationOption;
  [SecretRotation.DbtServiceToken]: TDbtServiceTokenRotationOption;
  [SecretRotation.WindowsLocalAccount]: TWindowsLocalAccountRotationOption;
  [SecretRotation.OpenRouterApiKey]: TOpenRouterApiKeyRotationOption;
  [SecretRotation.LiteLLMApiKey]: TLiteLLMApiKeyRotationOption;
  [SecretRotation.OpenAIServiceAccount]: TOpenAIServiceAccountRotationOption;
  [SecretRotation.HpIloLocalAccount]: THpIloRotationOption;
  [SecretRotation.SupabaseApiKey]: TSupabaseApiKeyRotationOption;
  [SecretRotation.SalesforceOauthCredentials]: TSalesforceOauthCredentialsRotationOption;
  [SecretRotation.DatadogApplicationKeySecret]: TDatadogApplicationKeySecretRotationOption;
  [SecretRotation.DatadogApiKey]: TDatadogApiKeyRotationOption;
  [SecretRotation.ConvexAccessKey]: TConvexAccessKeyRotationOption;
  [SecretRotation.FireworksApiKey]: TFireworksApiKeyRotationOption;
  [SecretRotation.SnowflakeUserKeyPair]: TSnowflakeUserKeyPairRotationOption;
  [SecretRotation.CloudflareApiToken]: TCloudflareApiTokenRotationOption;
  [SecretRotation.CloudflareR2AccessKey]: TCloudflareR2AccessKeyRotationOption;
  [SecretRotation.StripeApiKey]: TStripeApiKeyRotationOption;
  [SecretRotation.GcpServiceAccountKey]: TGcpServiceAccountKeyRotationOption;
  [SecretRotation.ClickHouseCredentials]: TClickHouseCredentialsRotationOption;
  [SecretRotation.GitLabServiceAccountToken]: TGitLabServiceAccountTokenRotationOption;
  [SecretRotation.GitLabGroupAccessToken]: TGitLabGroupAccessTokenRotationOption;
  [SecretRotation.HcpTerraformTeamToken]: THcpTerraformTeamTokenRotationOption;
};

export type TSecretRotationGeneratedCredentialsResponseMap = {
  [SecretRotation.PostgresCredentials]: TPostgresCredentialsRotationGeneratedCredentialsResponse;
  [SecretRotation.MsSqlCredentials]: TMsSqlCredentialsRotationGeneratedCredentialsResponse;
  [SecretRotation.MySqlCredentials]: TMySqlCredentialsRotationGeneratedCredentialsResponse;
  [SecretRotation.OracleDBCredentials]: TOracleDBCredentialsRotationGeneratedCredentialsResponse;
  [SecretRotation.Auth0ClientSecret]: TAuth0ClientSecretRotationGeneratedCredentialsResponse;
  [SecretRotation.AzureClientSecret]: TAzureClientSecretRotationGeneratedCredentialsResponse;
  [SecretRotation.LdapPassword]: TLdapPasswordRotationGeneratedCredentialsResponse;
  [SecretRotation.AwsIamUserSecret]: TAwsIamUserSecretRotationGeneratedCredentialsResponse;
  [SecretRotation.OktaClientSecret]: TOktaClientSecretRotationGeneratedCredentialsResponse;
  [SecretRotation.RedisCredentials]: TRedisCredentialsRotationGeneratedCredentialsResponse;
  [SecretRotation.MongoDBCredentials]: TMongoDBCredentialsRotationGeneratedCredentialsResponse;
  [SecretRotation.DatabricksServicePrincipalSecret]: TDatabricksServicePrincipalSecretRotationGeneratedCredentialsResponse;
  [SecretRotation.UnixLinuxLocalAccount]: TUnixLinuxLocalAccountRotationGeneratedCredentialsResponse;
  [SecretRotation.DbtServiceToken]: TDbtServiceTokenRotationGeneratedCredentialsResponse;
  [SecretRotation.WindowsLocalAccount]: TWindowsLocalAccountRotationGeneratedCredentialsResponse;
  [SecretRotation.OpenRouterApiKey]: TOpenRouterApiKeyRotationGeneratedCredentialsResponse;
  [SecretRotation.LiteLLMApiKey]: TLiteLLMApiKeyRotationGeneratedCredentialsResponse;
  [SecretRotation.OpenAIServiceAccount]: TOpenAIServiceAccountRotationGeneratedCredentialsResponse;
  [SecretRotation.HpIloLocalAccount]: THpIloRotationGeneratedCredentialsResponse;
  [SecretRotation.SupabaseApiKey]: TSupabaseApiKeyRotationGeneratedCredentialsResponse;
  [SecretRotation.SalesforceOauthCredentials]: TSalesforceOauthCredentialsRotationGeneratedCredentialsResponse;
  [SecretRotation.DatadogApplicationKeySecret]: TDatadogApplicationKeySecretRotationGeneratedCredentialsResponse;
  [SecretRotation.DatadogApiKey]: TDatadogApiKeyRotationGeneratedCredentialsResponse;
  [SecretRotation.ConvexAccessKey]: TConvexAccessKeyRotationGeneratedCredentialsResponse;
  [SecretRotation.FireworksApiKey]: TFireworksApiKeyRotationGeneratedCredentialsResponse;
  [SecretRotation.SnowflakeUserKeyPair]: TSnowflakeUserKeyPairRotationGeneratedCredentialsResponse;
  [SecretRotation.CloudflareApiToken]: TCloudflareApiTokenRotationGeneratedCredentialsResponse;
  [SecretRotation.CloudflareR2AccessKey]: TCloudflareR2AccessKeyRotationGeneratedCredentialsResponse;
  [SecretRotation.StripeApiKey]: TStripeApiKeyRotationGeneratedCredentialsResponse;
  [SecretRotation.GcpServiceAccountKey]: TGcpServiceAccountKeyRotationGeneratedCredentialsResponse;
  [SecretRotation.ClickHouseCredentials]: TClickHouseCredentialsRotationGeneratedCredentialsResponse;
  [SecretRotation.GitLabServiceAccountToken]: TGitLabServiceAccountTokenRotationGeneratedCredentialsResponse;
  [SecretRotation.GitLabGroupAccessToken]: TGitLabGroupAccessTokenRotationGeneratedCredentialsResponse;
  [SecretRotation.HcpTerraformTeamToken]: THcpTerraformTeamTokenRotationGeneratedCredentialsResponse;
};

// Unified type for local account reconciliation (Unix/Linux, Windows, and HP iLO)
export type TReconcileLocalAccountRotationDTO = {
  rotationId: string;
  type:
    | SecretRotation.UnixLinuxLocalAccount
    | SecretRotation.WindowsLocalAccount
    | SecretRotation.HpIloLocalAccount;
  // required for query invalidation
  secretPath: string;
  projectId: string;
};

export type TReconcileLocalAccountRotationResponse = {
  message: string;
  reconciled: boolean;
  secretRotation: TUnixLinuxLocalAccountRotation | TWindowsLocalAccountRotation | THpIloRotation;
};

export type TCheckSecretRotationV2CredentialsDTO = {
  rotationId: string;
  type: SecretRotation;
};
