import RE2 from "re2";

import {
  AppConnectionProvider,
  buildAwsConnectionConfig,
  AwsClient,
  TAwsConnection,
  TDaytonaConnection,
  JenkinsClient,
  TJenkinsConnection,
  PortainerClient,
  TPortainerConnection
} from "@app/domains/platform/app-connections/ce/module";
import { GcpSyncScope } from "@app/services/secret-sync/gcp/gcp-sync-enums";
import { SecretSync, SecretSyncPlanType } from "@app/services/secret-sync/secret-sync-enums";
import { DestinationDuplicateCheckFn } from "@app/services/secret-sync/secret-sync-types";

export const SECRET_SYNC_NAME_MAP: Record<SecretSync, string> = {
  [SecretSync.AWSParameterStore]: "AWS Parameter Store",
  [SecretSync.AWSSecretsManager]: "AWS Secrets Manager",
  [SecretSync.GitHub]: "GitHub",
  [SecretSync.GCPSecretManager]: "GCP Secret Manager",
  [SecretSync.AzureKeyVault]: "Azure Key Vault",
  [SecretSync.AzureAppConfiguration]: "Azure App Configuration",
  [SecretSync.AzureDevOps]: "Azure DevOps",
  [SecretSync.Databricks]: "Databricks",
  [SecretSync.Humanitec]: "Humanitec",
  [SecretSync.TerraformCloud]: "Terraform Cloud",
  [SecretSync.Camunda]: "Camunda",
  [SecretSync.Vercel]: "Vercel",
  [SecretSync.Windmill]: "Windmill",
  [SecretSync.HCVault]: "Hashicorp Vault",
  [SecretSync.TeamCity]: "TeamCity",
  [SecretSync.OCIVault]: "OCI Vault",
  [SecretSync.OnePass]: "1Password",
  [SecretSync.Heroku]: "Heroku",
  [SecretSync.Render]: "Render",
  [SecretSync.Flyio]: "Fly.io",
  [SecretSync.TriggerDev]: "Trigger.dev",
  [SecretSync.GitLab]: "GitLab",
  [SecretSync.CloudflarePages]: "Cloudflare Pages",
  [SecretSync.CloudflareWorkers]: "Cloudflare Workers",
  [SecretSync.CloudflareSecretsStore]: "Cloudflare Secrets Store",
  [SecretSync.Convex]: "Convex",
  [SecretSync.Supabase]: "Supabase",
  [SecretSync.Rundeck]: "Rundeck",
  [SecretSync.Portainer]: "Portainer",
  [SecretSync.Jenkins]: "Jenkins",
  [SecretSync.Coolify]: "Coolify",
  [SecretSync.Buildkite]: "Buildkite",
  [SecretSync.Zabbix]: "Zabbix",
  [SecretSync.Railway]: "Railway",
  [SecretSync.Checkly]: "Checkly",
  [SecretSync.DigitalOceanAppPlatform]: "Digital Ocean App Platform",
  [SecretSync.Netlify]: "Netlify",
  [SecretSync.Northflank]: "Northflank",
  [SecretSync.Bitbucket]: "Bitbucket",
  [SecretSync.LaravelForge]: "Laravel Forge",
  [SecretSync.Chef]: "Chef",
  [SecretSync.OctopusDeploy]: "Octopus Deploy",
  [SecretSync.CircleCI]: "CircleCI",
  [SecretSync.AzureEntraIdScim]: "Azure Entra ID SCIM",
  [SecretSync.ExternalInfisical]: "Infisical",
  [SecretSync.OVH]: "OVHcloud",
  [SecretSync.Devin]: "Devin",
  [SecretSync.Ona]: "Ona",
  [SecretSync.TravisCI]: "Travis CI",
  [SecretSync.Snowflake]: "Snowflake",
  [SecretSync.HasuraCloud]: "Hasura Cloud",
  [SecretSync.Qovery]: "Qovery",
  [SecretSync.Cloud66]: "Cloud 66",
  [SecretSync.Spacelift]: "Spacelift",
  [SecretSync.Daytona]: "Daytona",
  [SecretSync.DenoDeploy]: "Deno Deploy",
  [SecretSync.Keeper]: "Keeper Password Manager"
};

export const SECRET_SYNC_CONNECTION_MAP: Record<SecretSync, AppConnectionProvider> = {
  [SecretSync.AWSParameterStore]: AppConnectionProvider.AWS,
  [SecretSync.AWSSecretsManager]: AppConnectionProvider.AWS,
  [SecretSync.GitHub]: AppConnectionProvider.GitHub,
  [SecretSync.GCPSecretManager]: AppConnectionProvider.GCP,
  [SecretSync.AzureKeyVault]: AppConnectionProvider.AzureKeyVault,
  [SecretSync.AzureAppConfiguration]: AppConnectionProvider.AzureAppConfiguration,
  [SecretSync.AzureDevOps]: AppConnectionProvider.AzureDevOps,
  [SecretSync.Databricks]: AppConnectionProvider.Databricks,
  [SecretSync.Humanitec]: AppConnectionProvider.Humanitec,
  [SecretSync.TerraformCloud]: AppConnectionProvider.TerraformCloud,
  [SecretSync.Camunda]: AppConnectionProvider.Camunda,
  [SecretSync.Vercel]: AppConnectionProvider.Vercel,
  [SecretSync.Windmill]: AppConnectionProvider.Windmill,
  [SecretSync.HCVault]: AppConnectionProvider.HCVault,
  [SecretSync.TeamCity]: AppConnectionProvider.TeamCity,
  [SecretSync.OCIVault]: AppConnectionProvider.OCI,
  [SecretSync.OnePass]: AppConnectionProvider.OnePass,
  [SecretSync.Heroku]: AppConnectionProvider.Heroku,
  [SecretSync.Render]: AppConnectionProvider.Render,
  [SecretSync.Flyio]: AppConnectionProvider.Flyio,
  [SecretSync.TriggerDev]: AppConnectionProvider.TriggerDev,
  [SecretSync.GitLab]: AppConnectionProvider.GitLab,
  [SecretSync.CloudflarePages]: AppConnectionProvider.Cloudflare,
  [SecretSync.CloudflareWorkers]: AppConnectionProvider.Cloudflare,
  [SecretSync.CloudflareSecretsStore]: AppConnectionProvider.Cloudflare,
  [SecretSync.Convex]: AppConnectionProvider.Convex,
  [SecretSync.Supabase]: AppConnectionProvider.Supabase,
  [SecretSync.Rundeck]: AppConnectionProvider.Rundeck,
  [SecretSync.Portainer]: AppConnectionProvider.Portainer,
  [SecretSync.Jenkins]: AppConnectionProvider.Jenkins,
  [SecretSync.Coolify]: AppConnectionProvider.Coolify,
  [SecretSync.Buildkite]: AppConnectionProvider.Buildkite,
  [SecretSync.Zabbix]: AppConnectionProvider.Zabbix,
  [SecretSync.Railway]: AppConnectionProvider.Railway,
  [SecretSync.Checkly]: AppConnectionProvider.Checkly,
  [SecretSync.DigitalOceanAppPlatform]: AppConnectionProvider.DigitalOcean,
  [SecretSync.Netlify]: AppConnectionProvider.Netlify,
  [SecretSync.Northflank]: AppConnectionProvider.Northflank,
  [SecretSync.Bitbucket]: AppConnectionProvider.Bitbucket,
  [SecretSync.LaravelForge]: AppConnectionProvider.LaravelForge,
  [SecretSync.Chef]: AppConnectionProvider.Chef,
  [SecretSync.OctopusDeploy]: AppConnectionProvider.OctopusDeploy,
  [SecretSync.CircleCI]: AppConnectionProvider.CircleCI,
  [SecretSync.AzureEntraIdScim]: AppConnectionProvider.AzureEntraId,
  [SecretSync.ExternalInfisical]: AppConnectionProvider.ExternalInfisical,
  [SecretSync.OVH]: AppConnectionProvider.OVH,
  [SecretSync.Devin]: AppConnectionProvider.Devin,
  [SecretSync.Ona]: AppConnectionProvider.Ona,
  [SecretSync.TravisCI]: AppConnectionProvider.TravisCI,
  [SecretSync.Snowflake]: AppConnectionProvider.Snowflake,
  [SecretSync.HasuraCloud]: AppConnectionProvider.HasuraCloud,
  [SecretSync.Qovery]: AppConnectionProvider.Qovery,
  [SecretSync.Cloud66]: AppConnectionProvider.Cloud66,
  [SecretSync.Spacelift]: AppConnectionProvider.Spacelift,
  [SecretSync.Daytona]: AppConnectionProvider.Daytona,
  [SecretSync.DenoDeploy]: AppConnectionProvider.DenoDeploy,
  [SecretSync.Keeper]: AppConnectionProvider.Keeper
};

export const SECRET_SYNC_PLAN_MAP: Record<SecretSync, SecretSyncPlanType> = {
  [SecretSync.AWSParameterStore]: SecretSyncPlanType.Regular,
  [SecretSync.AWSSecretsManager]: SecretSyncPlanType.Regular,
  [SecretSync.GitHub]: SecretSyncPlanType.Regular,
  [SecretSync.GCPSecretManager]: SecretSyncPlanType.Regular,
  [SecretSync.AzureKeyVault]: SecretSyncPlanType.Regular,
  [SecretSync.AzureAppConfiguration]: SecretSyncPlanType.Regular,
  [SecretSync.AzureDevOps]: SecretSyncPlanType.Regular,
  [SecretSync.Databricks]: SecretSyncPlanType.Regular,
  [SecretSync.Humanitec]: SecretSyncPlanType.Regular,
  [SecretSync.TerraformCloud]: SecretSyncPlanType.Regular,
  [SecretSync.Camunda]: SecretSyncPlanType.Regular,
  [SecretSync.Vercel]: SecretSyncPlanType.Regular,
  [SecretSync.Windmill]: SecretSyncPlanType.Regular,
  [SecretSync.HCVault]: SecretSyncPlanType.Regular,
  [SecretSync.TeamCity]: SecretSyncPlanType.Regular,
  [SecretSync.OCIVault]: SecretSyncPlanType.Enterprise,
  [SecretSync.OnePass]: SecretSyncPlanType.Regular,
  [SecretSync.Heroku]: SecretSyncPlanType.Regular,
  [SecretSync.Render]: SecretSyncPlanType.Regular,
  [SecretSync.Flyio]: SecretSyncPlanType.Regular,
  [SecretSync.TriggerDev]: SecretSyncPlanType.Regular,
  [SecretSync.GitLab]: SecretSyncPlanType.Regular,
  [SecretSync.CloudflarePages]: SecretSyncPlanType.Regular,
  [SecretSync.CloudflareWorkers]: SecretSyncPlanType.Regular,
  [SecretSync.CloudflareSecretsStore]: SecretSyncPlanType.Regular,
  [SecretSync.Convex]: SecretSyncPlanType.Regular,
  [SecretSync.Supabase]: SecretSyncPlanType.Regular,
  [SecretSync.Rundeck]: SecretSyncPlanType.Regular,
  [SecretSync.Portainer]: SecretSyncPlanType.Regular,
  [SecretSync.Jenkins]: SecretSyncPlanType.Regular,
  [SecretSync.Coolify]: SecretSyncPlanType.Regular,
  [SecretSync.Buildkite]: SecretSyncPlanType.Regular,
  [SecretSync.Zabbix]: SecretSyncPlanType.Regular,
  [SecretSync.Railway]: SecretSyncPlanType.Regular,
  [SecretSync.Checkly]: SecretSyncPlanType.Regular,
  [SecretSync.DigitalOceanAppPlatform]: SecretSyncPlanType.Regular,
  [SecretSync.Netlify]: SecretSyncPlanType.Regular,
  [SecretSync.Northflank]: SecretSyncPlanType.Regular,
  [SecretSync.Bitbucket]: SecretSyncPlanType.Regular,
  [SecretSync.LaravelForge]: SecretSyncPlanType.Regular,
  [SecretSync.Chef]: SecretSyncPlanType.Enterprise,
  [SecretSync.OctopusDeploy]: SecretSyncPlanType.Regular,
  [SecretSync.CircleCI]: SecretSyncPlanType.Regular,
  [SecretSync.AzureEntraIdScim]: SecretSyncPlanType.Regular,
  [SecretSync.ExternalInfisical]: SecretSyncPlanType.Regular,
  [SecretSync.OVH]: SecretSyncPlanType.Regular,
  [SecretSync.Devin]: SecretSyncPlanType.Regular,
  [SecretSync.Ona]: SecretSyncPlanType.Regular,
  [SecretSync.TravisCI]: SecretSyncPlanType.Regular,
  [SecretSync.Snowflake]: SecretSyncPlanType.Regular,
  [SecretSync.HasuraCloud]: SecretSyncPlanType.Regular,
  [SecretSync.Qovery]: SecretSyncPlanType.Regular,
  [SecretSync.Cloud66]: SecretSyncPlanType.Regular,
  [SecretSync.Spacelift]: SecretSyncPlanType.Regular,
  [SecretSync.Daytona]: SecretSyncPlanType.Regular,
  [SecretSync.DenoDeploy]: SecretSyncPlanType.Regular,
  [SecretSync.Keeper]: SecretSyncPlanType.Regular
};

export const SECRET_SYNC_SKIP_FIELDS_MAP: Record<SecretSync, string[]> = {
  [SecretSync.AWSParameterStore]: [],
  [SecretSync.AWSSecretsManager]: ["mappingBehavior"],
  [SecretSync.GitHub]: [],
  [SecretSync.GCPSecretManager]: ["scope", "locationId", "userReplicaLocationIds"],
  [SecretSync.AzureKeyVault]: [],
  [SecretSync.AzureAppConfiguration]: ["label"],
  [SecretSync.AzureDevOps]: ["devopsProjectName"],
  [SecretSync.Databricks]: [],
  [SecretSync.Humanitec]: [],
  [SecretSync.TerraformCloud]: ["variableSetName", "workspaceName"],
  [SecretSync.Camunda]: [],
  [SecretSync.Vercel]: ["appName"],
  [SecretSync.Windmill]: [],
  [SecretSync.HCVault]: [],
  [SecretSync.TeamCity]: [],
  [SecretSync.OCIVault]: [],
  [SecretSync.OnePass]: ["valueLabel"],
  [SecretSync.Heroku]: ["appName"],
  [SecretSync.Render]: [],
  [SecretSync.Flyio]: [],
  [SecretSync.TriggerDev]: [],
  [SecretSync.GitLab]: [
    "projectName",
    "shouldProtectSecrets",
    "shouldMaskSecrets",
    "shouldHideSecrets",
    "targetEnvironment",
    "groupName",
    "groupId",
    "projectId"
  ],
  // Syncs of any variable type write to the same variables, so blocking duplicate destinations has to
  // cover them all or one project could overwrite another project's variables.
  [SecretSync.CloudflarePages]: ["variableType"],
  [SecretSync.CloudflareWorkers]: ["variableType"],
  [SecretSync.CloudflareSecretsStore]: ["storeName", "scopes"],
  [SecretSync.Convex]: [],
  [SecretSync.Supabase]: ["projectName"],
  [SecretSync.Rundeck]: [],
  [SecretSync.Portainer]: [],
  [SecretSync.Jenkins]: [],
  [SecretSync.Coolify]: ["resourceName"],
  [SecretSync.Buildkite]: ["clusterName", "pipelines"],
  [SecretSync.Zabbix]: ["hostName", "macroType"],
  [SecretSync.Railway]: ["projectName", "environmentName", "serviceName"],
  [SecretSync.Checkly]: ["groupName", "accountName"],
  [SecretSync.DigitalOceanAppPlatform]: ["appName"],
  [SecretSync.Netlify]: ["accountName", "siteName"],
  [SecretSync.Northflank]: [],
  [SecretSync.Bitbucket]: [],
  [SecretSync.LaravelForge]: [],
  [SecretSync.Chef]: [],
  [SecretSync.OctopusDeploy]: [],
  [SecretSync.CircleCI]: [],
  [SecretSync.AzureEntraIdScim]: [],
  [SecretSync.ExternalInfisical]: [],
  [SecretSync.OVH]: [],
  [SecretSync.Devin]: [],
  [SecretSync.Ona]: ["projectName"],
  [SecretSync.TravisCI]: ["repositorySlug"],
  [SecretSync.Snowflake]: [],
  [SecretSync.HasuraCloud]: ["projectName"],
  [SecretSync.Qovery]: ["organizationName", "projectName", "environmentName"],
  [SecretSync.Cloud66]: ["stackName"],
  [SecretSync.Spacelift]: ["contextName"],
  [SecretSync.Daytona]: [],
  [SecretSync.DenoDeploy]: ["appSlug"],
  [SecretSync.Keeper]: ["folderName"]
};

const defaultDuplicateCheck: DestinationDuplicateCheckFn = async () => true;

// Portainer environment and stack IDs are local to an instance, so identical IDs on
// different instances are not the same destination. The same address behind two
// gateways is two instances too, while `https://host` and `https://host:443` are one.
const getPortainerInstanceKey = (connection: TPortainerConnection) => {
  const url = new URL(new PortainerClient(connection).resolveInstanceUrl());
  const route = connection.gatewayPoolId ?? connection.gatewayId ?? "direct";

  return `${url.origin}${url.pathname.replace(/\/+$/, "")}@${route}`;
};

const portainerDuplicateCheck: DestinationDuplicateCheckFn = async ({ existingSync, newSync, decryptConnection }) => {
  if (!newSync.connectionId) return true;

  if (existingSync.connectionId === newSync.connectionId) {
    return true;
  }

  if (!existingSync.connectionId) return false;

  const [existingConn, newConn] = await Promise.all([
    decryptConnection(existingSync.connectionId),
    decryptConnection(newSync.connectionId)
  ]);

  return (
    getPortainerInstanceKey(existingConn as TPortainerConnection) ===
    getPortainerInstanceKey(newConn as TPortainerConnection)
  );
};

// Folder names are local to a Jenkins instance, so the same scope on two instances is two destinations. The
// same address behind two gateways is two instances too, while `https://host` and `https://host:443` are one.
const getJenkinsInstanceKey = (connection: TJenkinsConnection) => {
  const url = new URL(new JenkinsClient(connection).resolveInstanceUrl());
  const route = connection.gatewayPoolId ?? connection.gatewayId ?? "direct";

  return `${url.origin}${url.pathname.replace(new RE2("/+$"), "")}@${route}`;
};

const jenkinsDuplicateCheck: DestinationDuplicateCheckFn = async ({ existingSync, newSync, decryptConnection }) => {
  if (!newSync.connectionId) return true;

  if (existingSync.connectionId === newSync.connectionId) {
    return true;
  }

  if (!existingSync.connectionId) return false;

  const [existingConn, newConn] = await Promise.all([
    decryptConnection(existingSync.connectionId),
    decryptConnection(newSync.connectionId)
  ]);

  return (
    getJenkinsInstanceKey(existingConn as TJenkinsConnection) === getJenkinsInstanceKey(newConn as TJenkinsConnection)
  );
};

const awsDuplicateCheck: DestinationDuplicateCheckFn = async ({
  existingSync,
  newSync,
  decryptConnection,
  instanceConfigService
}) => {
  if (!newSync.connectionId) return true;

  if (existingSync.connectionId === newSync.connectionId) {
    return true;
  }

  if (!existingSync.connectionId) return false;

  const [existingConn, newConn] = await Promise.all([
    decryptConnection(existingSync.connectionId),
    decryptConnection(newSync.connectionId)
  ]);

  const existingAwsConn = existingConn as TAwsConnection;
  const newAwsConn = newConn as TAwsConnection;

  const [existingAccountId, newAccountId] = await Promise.all([
    new AwsClient(
      buildAwsConnectionConfig(existingAwsConn, existingAwsConn.credentials),
      instanceConfigService
    ).getAccountId(),
    new AwsClient(buildAwsConnectionConfig(newAwsConn, newAwsConn.credentials), instanceConfigService).getAccountId()
  ]);

  if (!existingAccountId || !newAccountId) return false;

  return existingAccountId === newAccountId;
};

// A Daytona API key is bound to one organization and nothing scopes below it, so two syncs collide
// exactly when their connections resolve to the same organization, whether or not they share a
// connection.
const daytonaDuplicateCheck: DestinationDuplicateCheckFn = async ({ existingSync, newSync, decryptConnection }) => {
  if (!newSync.connectionId || !existingSync.connectionId) return false;

  if (existingSync.connectionId === newSync.connectionId) return true;

  const [existingConn, newConn] = await Promise.all([
    decryptConnection(existingSync.connectionId),
    decryptConnection(newSync.connectionId)
  ]);

  const existingOrgId = (existingConn as TDaytonaConnection).credentials.organizationId;
  const newOrgId = (newConn as TDaytonaConnection).credentials.organizationId;

  if (!existingOrgId || !newOrgId) return false;

  return existingOrgId === newOrgId;
};

const gcpDuplicateCheck: DestinationDuplicateCheckFn = async ({ existingSync, newSync }) => {
  const existingConfig = existingSync.destinationConfig;
  const newConfig = newSync.destinationConfig;

  if (existingConfig.projectId !== newConfig.projectId) return false;

  if (newConfig.scope === GcpSyncScope.Region) {
    return existingConfig.scope === GcpSyncScope.Region && existingConfig.locationId === newConfig.locationId;
  }

  return existingConfig.scope === GcpSyncScope.Global;
};

export const DESTINATION_DUPLICATE_CHECK_MAP: Record<SecretSync, DestinationDuplicateCheckFn> = {
  [SecretSync.AWSParameterStore]: awsDuplicateCheck,
  [SecretSync.AWSSecretsManager]: awsDuplicateCheck,
  [SecretSync.GitHub]: defaultDuplicateCheck,
  [SecretSync.GCPSecretManager]: gcpDuplicateCheck,
  [SecretSync.AzureKeyVault]: defaultDuplicateCheck,
  [SecretSync.AzureAppConfiguration]: defaultDuplicateCheck,
  [SecretSync.AzureDevOps]: defaultDuplicateCheck,
  [SecretSync.Databricks]: defaultDuplicateCheck,
  [SecretSync.Humanitec]: defaultDuplicateCheck,
  [SecretSync.TerraformCloud]: defaultDuplicateCheck,
  [SecretSync.Camunda]: defaultDuplicateCheck,
  [SecretSync.Vercel]: defaultDuplicateCheck,
  [SecretSync.Windmill]: defaultDuplicateCheck,
  [SecretSync.HCVault]: defaultDuplicateCheck,
  [SecretSync.TeamCity]: defaultDuplicateCheck,
  [SecretSync.OCIVault]: defaultDuplicateCheck,
  [SecretSync.OnePass]: defaultDuplicateCheck,
  [SecretSync.Heroku]: defaultDuplicateCheck,
  [SecretSync.Render]: defaultDuplicateCheck,
  [SecretSync.Flyio]: defaultDuplicateCheck,
  [SecretSync.TriggerDev]: defaultDuplicateCheck,
  [SecretSync.GitLab]: async ({ existingSync, newSync }) => {
    const existingConfig = existingSync.destinationConfig;
    const newConfig = newSync.destinationConfig;

    const existingTargetEnv = existingConfig.targetEnvironment as string | undefined;
    const newTargetEnv = newConfig.targetEnvironment as string | undefined;

    const wildcardValues = ["*", ""];

    if (
      (newConfig.scope as string) === "group"
        ? existingConfig.groupId !== newConfig.groupId
        : existingConfig.projectId !== newConfig.projectId
    )
      return false;

    // If either has wildcard, it conflicts with any targetEnvironment
    if (
      !existingTargetEnv ||
      !newTargetEnv ||
      wildcardValues.includes(existingTargetEnv) ||
      wildcardValues.includes(newTargetEnv)
    ) {
      return true;
    }

    return existingTargetEnv === newTargetEnv;
  },
  [SecretSync.CloudflarePages]: defaultDuplicateCheck,
  [SecretSync.CloudflareWorkers]: defaultDuplicateCheck,
  [SecretSync.CloudflareSecretsStore]: defaultDuplicateCheck,
  [SecretSync.Convex]: defaultDuplicateCheck,
  [SecretSync.Supabase]: defaultDuplicateCheck,
  [SecretSync.Rundeck]: defaultDuplicateCheck,
  [SecretSync.Portainer]: portainerDuplicateCheck,
  [SecretSync.Jenkins]: jenkinsDuplicateCheck,
  [SecretSync.Coolify]: defaultDuplicateCheck,
  [SecretSync.Buildkite]: defaultDuplicateCheck,
  [SecretSync.Zabbix]: defaultDuplicateCheck,
  [SecretSync.Railway]: defaultDuplicateCheck,
  [SecretSync.Checkly]: defaultDuplicateCheck,
  [SecretSync.DigitalOceanAppPlatform]: defaultDuplicateCheck,
  [SecretSync.Netlify]: defaultDuplicateCheck,
  [SecretSync.Northflank]: defaultDuplicateCheck,
  [SecretSync.Bitbucket]: defaultDuplicateCheck,
  [SecretSync.LaravelForge]: defaultDuplicateCheck,
  [SecretSync.Chef]: defaultDuplicateCheck,
  [SecretSync.OctopusDeploy]: defaultDuplicateCheck,
  [SecretSync.CircleCI]: defaultDuplicateCheck,
  [SecretSync.AzureEntraIdScim]: defaultDuplicateCheck,
  [SecretSync.ExternalInfisical]: defaultDuplicateCheck,
  [SecretSync.OVH]: defaultDuplicateCheck,
  [SecretSync.Devin]: defaultDuplicateCheck,
  [SecretSync.Ona]: defaultDuplicateCheck,
  [SecretSync.TravisCI]: defaultDuplicateCheck,
  [SecretSync.Snowflake]: defaultDuplicateCheck,
  [SecretSync.HasuraCloud]: defaultDuplicateCheck,
  [SecretSync.Qovery]: defaultDuplicateCheck,
  [SecretSync.Cloud66]: defaultDuplicateCheck,
  [SecretSync.Spacelift]: defaultDuplicateCheck,
  [SecretSync.Daytona]: daytonaDuplicateCheck,
  [SecretSync.DenoDeploy]: defaultDuplicateCheck,
  [SecretSync.Keeper]: defaultDuplicateCheck
};

/**
 * Destinations that require a daily retry when their last sync has failed.
 * These providers may be unavailable due to network partitions or temporary
 * outages that outlast the normal BullMQ retry window, so the resource-cleanup
 * queue re-enqueues them once per day until they succeed.
 */
export const SECRET_SYNC_DAILY_RETRY_DESTINATIONS = new Set<SecretSync>([SecretSync.ExternalInfisical]);
