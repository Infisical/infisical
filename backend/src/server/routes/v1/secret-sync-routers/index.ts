import { registerChefSyncRouter } from "@app/ee/routes/v1/secret-sync-routers/chef-sync-router";
import { registerOCIVaultSyncRouter } from "@app/ee/routes/v1/secret-sync-routers/oci-vault-sync-router";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";

import { registerOnePassSyncRouter } from "./1password-sync-router";
import { registerAwsParameterStoreSyncRouter } from "./aws-parameter-store-sync-router";
import { registerAwsSecretsManagerSyncRouter } from "./aws-secrets-manager-sync-router";
import { registerAzureAppConfigurationSyncRouter } from "./azure-app-configuration-sync-router";
import { registerAzureDevOpsSyncRouter } from "./azure-devops-sync-router";
import { registerAzureEntraIdScimSyncRouter } from "./azure-entra-id-scim-sync-router";
import { registerAzureKeyVaultSyncRouter } from "./azure-key-vault-sync-router";
import { registerBitbucketSyncRouter } from "./bitbucket-sync-router";
import { registerBuildkiteSyncRouter } from "./buildkite-sync-router";
import { registerCamundaSyncRouter } from "./camunda-sync-router";
import { registerChecklySyncRouter } from "./checkly-sync-router";
import { registerCircleCISyncRouter } from "./circleci-sync-router";
import { registerCloud66SyncRouter } from "./cloud66-sync-router";
import { registerCloudflarePagesSyncRouter } from "./cloudflare-pages-sync-router";
import { registerCloudflareSecretsStoreSyncRouter } from "./cloudflare-secrets-store-sync-router";
import { registerCloudflareWorkersSyncRouter } from "./cloudflare-workers-sync-router";
import { registerConvexSyncRouter } from "./convex-sync-router";
import { registerCoolifySyncRouter } from "./coolify-sync-router";
import { registerDatabricksSyncRouter } from "./databricks-sync-router";
import { registerDaytonaSyncRouter } from "./daytona-sync-router";
import { registerDenoDeploySyncRouter } from "./deno-deploy-sync-router";
import { registerDevinSyncRouter } from "./devin-sync-router";
import { registerDigitalOceanAppPlatformSyncRouter } from "./digital-ocean-app-platform-sync-router";
import { registerExternalInfisicalSyncRouter } from "./external-infisical-sync-router";
import { registerFlyioSyncRouter } from "./flyio-sync-router";
import { registerGcpSyncRouter } from "./gcp-sync-router";
import { registerGitHubSyncRouter } from "./github-sync-router";
import { registerGitLabSyncRouter } from "./gitlab-sync-router";
import { registerHasuraCloudSyncRouter } from "./hasura-cloud-sync-router";
import { registerHCVaultSyncRouter } from "./hc-vault-sync-router";
import { registerHerokuSyncRouter } from "./heroku-sync-router";
import { registerHumanitecSyncRouter } from "./humanitec-sync-router";
import { registerJenkinsSyncRouter } from "./jenkins-sync-router";
import { registerKeeperSyncRouter } from "./keeper-sync-router";
import { registerLaravelForgeSyncRouter } from "./laravel-forge-sync-router";
import { registerNetlifySyncRouter } from "./netlify-sync-router";
import { registerNorthflankSyncRouter } from "./northflank-sync-router";
import { registerOctopusDeploySyncRouter } from "./octopus-deploy-sync-router";
import { registerOnaSyncRouter } from "./ona-sync-router";
import { registerOvhSyncRouter } from "./ovh-sync-router";
import { registerPortainerSyncRouter } from "./portainer-sync-router";
import { registerQoverySyncRouter } from "./qovery-sync-router";
import { registerRailwaySyncRouter } from "./railway-sync-router";
import { registerRenderSyncRouter } from "./render-sync-router";
import { registerRundeckSyncRouter } from "./rundeck-sync-router";
import { registerSnowflakeSyncRouter } from "./snowflake-sync-router";
import { registerSpaceliftSyncRouter } from "./spacelift-sync-router";
import { registerSupabaseSyncRouter } from "./supabase-sync-router";
import { registerTeamCitySyncRouter } from "./teamcity-sync-router";
import { registerTerraformCloudSyncRouter } from "./terraform-cloud-sync-router";
import { registerTravisCISyncRouter } from "./travis-ci-sync-router";
import { registerTriggerDevSyncRouter } from "./trigger-dev-sync-router";
import { registerVercelSyncRouter } from "./vercel-sync-router";
import { registerWindmillSyncRouter } from "./windmill-sync-router";
import { registerZabbixSyncRouter } from "./zabbix-sync-router";

export * from "./secret-sync-router";

export const SECRET_SYNC_REGISTER_ROUTER_MAP: Record<SecretSync, (server: FastifyZodProvider) => Promise<void>> = {
  [SecretSync.AWSParameterStore]: registerAwsParameterStoreSyncRouter,
  [SecretSync.AWSSecretsManager]: registerAwsSecretsManagerSyncRouter,
  [SecretSync.GitHub]: registerGitHubSyncRouter,
  [SecretSync.GCPSecretManager]: registerGcpSyncRouter,
  [SecretSync.AzureKeyVault]: registerAzureKeyVaultSyncRouter,
  [SecretSync.AzureAppConfiguration]: registerAzureAppConfigurationSyncRouter,
  [SecretSync.AzureDevOps]: registerAzureDevOpsSyncRouter,
  [SecretSync.Databricks]: registerDatabricksSyncRouter,
  [SecretSync.Humanitec]: registerHumanitecSyncRouter,
  [SecretSync.TerraformCloud]: registerTerraformCloudSyncRouter,
  [SecretSync.Camunda]: registerCamundaSyncRouter,
  [SecretSync.Vercel]: registerVercelSyncRouter,
  [SecretSync.Windmill]: registerWindmillSyncRouter,
  [SecretSync.HCVault]: registerHCVaultSyncRouter,
  [SecretSync.TeamCity]: registerTeamCitySyncRouter,
  [SecretSync.OCIVault]: registerOCIVaultSyncRouter,
  [SecretSync.OnePass]: registerOnePassSyncRouter,
  [SecretSync.Heroku]: registerHerokuSyncRouter,
  [SecretSync.Render]: registerRenderSyncRouter,
  [SecretSync.Flyio]: registerFlyioSyncRouter,
  [SecretSync.TriggerDev]: registerTriggerDevSyncRouter,
  [SecretSync.GitLab]: registerGitLabSyncRouter,
  [SecretSync.CloudflarePages]: registerCloudflarePagesSyncRouter,
  [SecretSync.CloudflareWorkers]: registerCloudflareWorkersSyncRouter,
  [SecretSync.CloudflareSecretsStore]: registerCloudflareSecretsStoreSyncRouter,
  [SecretSync.Convex]: registerConvexSyncRouter,
  [SecretSync.Supabase]: registerSupabaseSyncRouter,
  [SecretSync.Rundeck]: registerRundeckSyncRouter,
  [SecretSync.Portainer]: registerPortainerSyncRouter,
  [SecretSync.Zabbix]: registerZabbixSyncRouter,
  [SecretSync.Railway]: registerRailwaySyncRouter,
  [SecretSync.Checkly]: registerChecklySyncRouter,
  [SecretSync.DigitalOceanAppPlatform]: registerDigitalOceanAppPlatformSyncRouter,
  [SecretSync.Netlify]: registerNetlifySyncRouter,
  [SecretSync.Northflank]: registerNorthflankSyncRouter,
  [SecretSync.Bitbucket]: registerBitbucketSyncRouter,
  [SecretSync.LaravelForge]: registerLaravelForgeSyncRouter,
  [SecretSync.Chef]: registerChefSyncRouter,
  [SecretSync.OctopusDeploy]: registerOctopusDeploySyncRouter,
  [SecretSync.CircleCI]: registerCircleCISyncRouter,
  [SecretSync.AzureEntraIdScim]: registerAzureEntraIdScimSyncRouter,
  [SecretSync.ExternalInfisical]: registerExternalInfisicalSyncRouter,
  [SecretSync.OVH]: registerOvhSyncRouter,
  [SecretSync.Devin]: registerDevinSyncRouter,
  [SecretSync.Ona]: registerOnaSyncRouter,
  [SecretSync.TravisCI]: registerTravisCISyncRouter,
  [SecretSync.Snowflake]: registerSnowflakeSyncRouter,
  [SecretSync.HasuraCloud]: registerHasuraCloudSyncRouter,
  [SecretSync.Qovery]: registerQoverySyncRouter,
  [SecretSync.Cloud66]: registerCloud66SyncRouter,
  [SecretSync.Spacelift]: registerSpaceliftSyncRouter,
  [SecretSync.Daytona]: registerDaytonaSyncRouter,
  [SecretSync.DenoDeploy]: registerDenoDeploySyncRouter,
  [SecretSync.Keeper]: registerKeeperSyncRouter,
  [SecretSync.Jenkins]: registerJenkinsSyncRouter,
  [SecretSync.Coolify]: registerCoolifySyncRouter,
  [SecretSync.Buildkite]: registerBuildkiteSyncRouter
};
