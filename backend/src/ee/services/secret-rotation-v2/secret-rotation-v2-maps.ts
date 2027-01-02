import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";

export const SECRET_ROTATION_NAME_MAP: Record<SecretRotation, string> = {
  [SecretRotation.PostgresCredentials]: "PostgreSQL Credentials",
  [SecretRotation.MsSqlCredentials]: "Microsoft SQL Server Credentials",
  [SecretRotation.MySqlCredentials]: "MySQL Credentials",
  [SecretRotation.OracleDBCredentials]: "OracleDB Credentials",
  [SecretRotation.Auth0ClientSecret]: "Auth0 Client Secret",
  [SecretRotation.AzureClientSecret]: "Azure Client Secret",
  [SecretRotation.AwsIamUserSecret]: "AWS IAM User Secret",
  [SecretRotation.LdapPassword]: "LDAP Password",
  [SecretRotation.OktaClientSecret]: "Okta Client Secret",
  [SecretRotation.RedisCredentials]: "Redis Credentials",
  [SecretRotation.MongoDBCredentials]: "MongoDB Credentials",
  [SecretRotation.DatabricksServicePrincipalSecret]: "Databricks Service Principal Secret",
  [SecretRotation.UnixLinuxLocalAccount]: "Unix/Linux Local Account",
  [SecretRotation.DbtServiceToken]: "DBT Service Token",
  [SecretRotation.WindowsLocalAccount]: "Windows Local Account",
  [SecretRotation.OpenRouterApiKey]: "OpenRouter API Key",
  [SecretRotation.LiteLLMApiKey]: "LiteLLM API Key",
  [SecretRotation.OpenAIServiceAccount]: "OpenAI Service Account",
  [SecretRotation.HpIloLocalAccount]: "HP iLO Local Account",
  [SecretRotation.SupabaseApiKey]: "Supabase API Key",
  [SecretRotation.SalesforceOauthCredentials]: "Salesforce OAuth Credentials",
  [SecretRotation.DatadogApplicationKeySecret]: "Datadog Application Key",
  [SecretRotation.DatadogApiKey]: "Datadog API Key",
  [SecretRotation.ConvexAccessKey]: "Convex Access Key",
  [SecretRotation.FireworksApiKey]: "Fireworks Secret",
  [SecretRotation.SnowflakeUserKeyPair]: "Snowflake User Key Pair",
  [SecretRotation.CloudflareApiToken]: "Cloudflare API Token",
  [SecretRotation.CloudflareR2AccessKey]: "Cloudflare R2 Access Key",
  [SecretRotation.StripeApiKey]: "Stripe API Key",
  [SecretRotation.GcpServiceAccountKey]: "GCP Service Account Key",
  [SecretRotation.ClickHouseCredentials]: "ClickHouse Credentials",
  [SecretRotation.GitLabServiceAccountToken]: "GitLab Service Account Token",
  [SecretRotation.GitLabGroupAccessToken]: "GitLab Group Access Token",
  [SecretRotation.HcpTerraformTeamToken]: "HCP Terraform Team Token"
};

export const SECRET_ROTATION_CONNECTION_MAP: Record<SecretRotation, AppConnectionProvider> = {
  [SecretRotation.PostgresCredentials]: AppConnectionProvider.Postgres,
  [SecretRotation.MsSqlCredentials]: AppConnectionProvider.MsSql,
  [SecretRotation.MySqlCredentials]: AppConnectionProvider.MySql,
  [SecretRotation.OracleDBCredentials]: AppConnectionProvider.OracleDB,
  [SecretRotation.Auth0ClientSecret]: AppConnectionProvider.Auth0,
  [SecretRotation.AzureClientSecret]: AppConnectionProvider.AzureClientSecrets,
  [SecretRotation.AwsIamUserSecret]: AppConnectionProvider.AWS,
  [SecretRotation.LdapPassword]: AppConnectionProvider.LDAP,
  [SecretRotation.OktaClientSecret]: AppConnectionProvider.Okta,
  [SecretRotation.RedisCredentials]: AppConnectionProvider.Redis,
  [SecretRotation.MongoDBCredentials]: AppConnectionProvider.MongoDB,
  [SecretRotation.DatabricksServicePrincipalSecret]: AppConnectionProvider.Databricks,
  [SecretRotation.UnixLinuxLocalAccount]: AppConnectionProvider.SSH,
  [SecretRotation.DbtServiceToken]: AppConnectionProvider.Dbt,
  [SecretRotation.WindowsLocalAccount]: AppConnectionProvider.SMB,
  [SecretRotation.OpenRouterApiKey]: AppConnectionProvider.OpenRouter,
  [SecretRotation.LiteLLMApiKey]: AppConnectionProvider.LiteLLM,
  [SecretRotation.OpenAIServiceAccount]: AppConnectionProvider.OpenAI,
  [SecretRotation.HpIloLocalAccount]: AppConnectionProvider.SSH,
  [SecretRotation.SupabaseApiKey]: AppConnectionProvider.Supabase,
  [SecretRotation.SalesforceOauthCredentials]: AppConnectionProvider.Salesforce,
  [SecretRotation.DatadogApplicationKeySecret]: AppConnectionProvider.Datadog,
  [SecretRotation.DatadogApiKey]: AppConnectionProvider.Datadog,
  [SecretRotation.ConvexAccessKey]: AppConnectionProvider.Convex,
  [SecretRotation.FireworksApiKey]: AppConnectionProvider.Fireworks,
  [SecretRotation.SnowflakeUserKeyPair]: AppConnectionProvider.Snowflake,
  [SecretRotation.CloudflareApiToken]: AppConnectionProvider.Cloudflare,
  [SecretRotation.CloudflareR2AccessKey]: AppConnectionProvider.Cloudflare,
  [SecretRotation.StripeApiKey]: AppConnectionProvider.Stripe,
  [SecretRotation.GcpServiceAccountKey]: AppConnectionProvider.GCP,
  [SecretRotation.ClickHouseCredentials]: AppConnectionProvider.ClickHouse,
  [SecretRotation.GitLabServiceAccountToken]: AppConnectionProvider.GitLab,
  [SecretRotation.GitLabGroupAccessToken]: AppConnectionProvider.GitLab,
  [SecretRotation.HcpTerraformTeamToken]: AppConnectionProvider.TerraformCloud
};

const SECRET_ROTATION_ADDITIONAL_CONNECTION_MAP: Partial<Record<SecretRotation, AppConnectionProvider[]>> = {
  [SecretRotation.HpIloLocalAccount]: [AppConnectionProvider.Redfish]
};

export const getSecretRotationConnectionApps = (
  type: SecretRotation
): [AppConnectionProvider, ...AppConnectionProvider[]] => [
  SECRET_ROTATION_CONNECTION_MAP[type],
  ...(SECRET_ROTATION_ADDITIONAL_CONNECTION_MAP[type] ?? [])
];

/**
 * Rotations whose credentials get an expiry derived from the rotation interval when they are created. A new
 * interval can't move that expiry, so changing it rotates right away and the schedule follows from there.
 */
export const SECRET_ROTATIONS_ROTATED_ON_INTERVAL_CHANGE = new Set<SecretRotation>([
  SecretRotation.GitLabServiceAccountToken,
  SecretRotation.GitLabGroupAccessToken,
  SecretRotation.HcpTerraformTeamToken
]);
