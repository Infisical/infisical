import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";

import { registerAuth0ClientSecretRotationRouter } from "./auth0-client-secret-rotation-router";
import { registerAwsIamUserSecretRotationRouter } from "./aws-iam-user-secret-rotation-router";
import { registerAzureClientSecretRotationRouter } from "./azure-client-secret-rotation-router";
import { registerClickHouseCredentialsRotationRouter } from "./clickhouse-credentials-rotation-router";
import { registerCloudflareApiTokenRotationRouter } from "./cloudflare-api-token-rotation-router";
import { registerCloudflareR2AccessKeyRotationRouter } from "./cloudflare-r2-access-key-rotation-router";
import { registerConvexAccessKeyRotationRouter } from "./convex-access-key-rotation-router";
import { registerDatabricksServicePrincipalSecretRotationRouter } from "./databricks-service-principal-secret-rotation-router";
import { registerDatadogApiKeyRotationRouter } from "./datadog-api-key-rotation-router";
import { registerDatadogApplicationKeySecretRotationRouter } from "./datadog-application-key-secret-rotation-router";
import { registerDbtServiceTokenRotationRouter } from "./dbt-service-token-rotation-router";
import { registerFireworksApiKeyRotationRouter } from "./fireworks-api-key-rotation-router";
import { registerGcpServiceAccountKeyRotationRouter } from "./gcp-service-account-key-rotation-router";
import { registerGitLabGroupAccessTokenRotationRouter } from "./gitlab-group-access-token-rotation-router";
import { registerGitLabServiceAccountTokenRotationRouter } from "./gitlab-service-account-token-rotation-router";
import { registerHcpTerraformTeamTokenRotationRouter } from "./hcp-terraform-team-token-rotation-router";
import { registerHpIloRotationRouter } from "./hp-ilo-rotation-router";
import { registerLdapPasswordRotationRouter } from "./ldap-password-rotation-router";
import { registerLiteLLMApiKeyRotationRouter } from "./litellm-api-key-rotation-router";
import { registerMongoDBCredentialsRotationRouter } from "./mongodb-credentials-rotation-router";
import { registerMsSqlCredentialsRotationRouter } from "./mssql-credentials-rotation-router";
import { registerMySqlCredentialsRotationRouter } from "./mysql-credentials-rotation-router";
import { registerOktaClientSecretRotationRouter } from "./okta-client-secret-rotation-router";
import { registerOpenRouterApiKeyRotationRouter } from "./open-router-api-key-rotation-router";
import { registerOpenAIServiceAccountRotationRouter } from "./openai-service-account-rotation-router";
import { registerOracleDBCredentialsRotationRouter } from "./oracledb-credentials-rotation-router";
import { registerPostgresCredentialsRotationRouter } from "./postgres-credentials-rotation-router";
import { registerRedisCredentialsRotationRouter } from "./redis-credentials-rotation-router";
import { registerSalesforceOauthCredentialsRotationRouter } from "./salesforce-oauth-credentials-rotation-router";
import { registerSnowflakeUserKeyPairRotationRouter } from "./snowflake-user-key-pair-rotation-router";
import { registerStripeApiKeyRotationRouter } from "./stripe-api-key-rotation-router";
import { registerSupabaseApiKeyRotationRouter } from "./supabase-api-key-rotation-router";
import { registerUnixLinuxLocalAccountRotationRouter } from "./unix-linux-local-account-rotation-router";
import { registerWindowsLocalAccountRotationRouter } from "./windows-local-account-rotation-router";

export * from "./secret-rotation-v2-router";

export const SECRET_ROTATION_REGISTER_ROUTER_MAP: Record<
  SecretRotation,
  (server: FastifyZodProvider) => Promise<void>
> = {
  [SecretRotation.PostgresCredentials]: registerPostgresCredentialsRotationRouter,
  [SecretRotation.MsSqlCredentials]: registerMsSqlCredentialsRotationRouter,
  [SecretRotation.MySqlCredentials]: registerMySqlCredentialsRotationRouter,
  [SecretRotation.OracleDBCredentials]: registerOracleDBCredentialsRotationRouter,
  [SecretRotation.Auth0ClientSecret]: registerAuth0ClientSecretRotationRouter,
  [SecretRotation.AzureClientSecret]: registerAzureClientSecretRotationRouter,
  [SecretRotation.AwsIamUserSecret]: registerAwsIamUserSecretRotationRouter,
  [SecretRotation.LdapPassword]: registerLdapPasswordRotationRouter,
  [SecretRotation.OktaClientSecret]: registerOktaClientSecretRotationRouter,
  [SecretRotation.RedisCredentials]: registerRedisCredentialsRotationRouter,
  [SecretRotation.MongoDBCredentials]: registerMongoDBCredentialsRotationRouter,
  [SecretRotation.DatabricksServicePrincipalSecret]: registerDatabricksServicePrincipalSecretRotationRouter,
  [SecretRotation.UnixLinuxLocalAccount]: registerUnixLinuxLocalAccountRotationRouter,
  [SecretRotation.DbtServiceToken]: registerDbtServiceTokenRotationRouter,
  [SecretRotation.WindowsLocalAccount]: registerWindowsLocalAccountRotationRouter,
  [SecretRotation.OpenRouterApiKey]: registerOpenRouterApiKeyRotationRouter,
  [SecretRotation.LiteLLMApiKey]: registerLiteLLMApiKeyRotationRouter,
  [SecretRotation.OpenAIServiceAccount]: registerOpenAIServiceAccountRotationRouter,
  [SecretRotation.HpIloLocalAccount]: registerHpIloRotationRouter,
  [SecretRotation.SupabaseApiKey]: registerSupabaseApiKeyRotationRouter,
  [SecretRotation.SalesforceOauthCredentials]: registerSalesforceOauthCredentialsRotationRouter,
  [SecretRotation.DatadogApplicationKeySecret]: registerDatadogApplicationKeySecretRotationRouter,
  [SecretRotation.DatadogApiKey]: registerDatadogApiKeyRotationRouter,
  [SecretRotation.ConvexAccessKey]: registerConvexAccessKeyRotationRouter,
  [SecretRotation.FireworksApiKey]: registerFireworksApiKeyRotationRouter,
  [SecretRotation.SnowflakeUserKeyPair]: registerSnowflakeUserKeyPairRotationRouter,
  [SecretRotation.CloudflareApiToken]: registerCloudflareApiTokenRotationRouter,
  [SecretRotation.CloudflareR2AccessKey]: registerCloudflareR2AccessKeyRotationRouter,
  [SecretRotation.StripeApiKey]: registerStripeApiKeyRotationRouter,
  [SecretRotation.GcpServiceAccountKey]: registerGcpServiceAccountKeyRotationRouter,
  [SecretRotation.ClickHouseCredentials]: registerClickHouseCredentialsRotationRouter,
  [SecretRotation.GitLabServiceAccountToken]: registerGitLabServiceAccountTokenRotationRouter,
  [SecretRotation.GitLabGroupAccessToken]: registerGitLabGroupAccessTokenRotationRouter,
  [SecretRotation.HcpTerraformTeamToken]: registerHcpTerraformTeamTokenRotationRouter
};
