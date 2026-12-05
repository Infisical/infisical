import { SecretSync, SecretSyncImportBehavior } from "@app/hooks/api/secretSyncs";
import { DiscriminativePick } from "@app/types";

import { TOnePassSync } from "./1password-sync";
import { TAwsParameterStoreSync } from "./aws-parameter-store-sync";
import { TAwsSecretsManagerSync } from "./aws-secrets-manager-sync";
import { TAzureAppConfigurationSync } from "./azure-app-configuration-sync";
import { TAzureDevOpsSync } from "./azure-devops-sync";
import { TAzureEntraIdScimSync } from "./azure-entra-id-scim-sync";
import { TAzureKeyVaultSync } from "./azure-key-vault-sync";
import { TBitbucketSync } from "./bitbucket-sync";
import { TBuildkiteSync } from "./buildkite-sync";
import { TCamundaSync } from "./camunda-sync";
import { TChecklySync } from "./checkly-sync";
import { TChefSync } from "./chef-sync";
import { TCircleCISync } from "./circleci-sync";
import { TCloud66Sync } from "./cloud-66-sync";
import { TCloudflarePagesSync } from "./cloudflare-pages-sync";
import { TCloudflareSecretsStoreSync } from "./cloudflare-secrets-store-sync";
import { TCloudflareWorkersSync } from "./cloudflare-workers-sync";
import { TConvexSync } from "./convex-sync";
import { TCoolifySync } from "./coolify-sync";
import { TDatabricksSync } from "./databricks-sync";
import { TDaytonaSync } from "./daytona-sync";
import { TDenoDeploySync } from "./deno-deploy-sync";
import { TDevinSync } from "./devin-sync";
import { TDigitalOceanAppPlatformSync } from "./digital-ocean-app-platform-sync";
import { TExternalInfisicalSync } from "./external-infisical-sync";
import { TFlyioSync } from "./flyio-sync";
import { TGcpSync } from "./gcp-sync";
import { TGitHubSync } from "./github-sync";
import { TGitLabSync } from "./gitlab-sync";
import { THasuraCloudSync } from "./hasura-cloud-sync";
import { THCVaultSync } from "./hc-vault-sync";
import { THerokuSync } from "./heroku-sync";
import { THumanitecSync } from "./humanitec-sync";
import { TJenkinsSync } from "./jenkins-sync";
import { TKeeperSync } from "./keeper-sync";
import { TLaravelForgeSync } from "./laravel-forge-sync";
import { TNetlifySync } from "./netlify-sync";
import { TNorthflankSync } from "./northflank-sync";
import { TOCIVaultSync } from "./oci-vault-sync";
import { TOctopusDeploySync } from "./octopus-deploy-sync";
import { TOnaSync } from "./ona-sync";
import { TOvhSync } from "./ovh-sync";
import { TPortainerSync } from "./portainer-sync";
import { TQoverySync } from "./qovery-sync";
import { TRailwaySync } from "./railway-sync";
import { TRenderSync } from "./render-sync";
import { TRundeckSync } from "./rundeck-sync";
import { TSnowflakeSync } from "./snowflake-sync";
import { TSpaceliftSync } from "./spacelift-sync";
import { TSupabaseSync } from "./supabase";
import { TTeamCitySync } from "./teamcity-sync";
import { TTerraformCloudSync } from "./terraform-cloud-sync";
import { TTravisCISync } from "./travis-ci-sync";
import { TTriggerDevSync } from "./trigger-dev-sync";
import { TVercelSync } from "./vercel-sync";
import { TWindmillSync } from "./windmill-sync";
import { TZabbixSync } from "./zabbix-sync";

export type TSecretSyncOption = {
  name: string;
  destination: SecretSync;
  canImportSecrets: boolean;
  supportsKeySchema?: boolean;
  supportsDisableSecretDeletion?: boolean;
  supportsPreserveFolderStructure?: boolean;
  canRemoveSecretsOnDeletion?: boolean;
  enterprise?: boolean;
};

export type TSecretSync =
  | TAwsParameterStoreSync
  | TAwsSecretsManagerSync
  | TGitHubSync
  | TGcpSync
  | TAzureKeyVaultSync
  | TAzureAppConfigurationSync
  | TAzureDevOpsSync
  | TDatabricksSync
  | THumanitecSync
  | TTerraformCloudSync
  | TCamundaSync
  | TVercelSync
  | TWindmillSync
  | THCVaultSync
  | TTeamCitySync
  | TOCIVaultSync
  | TOnePassSync
  | THerokuSync
  | TRenderSync
  | TFlyioSync
  | TGitLabSync
  | TCloudflarePagesSync
  | TCloudflareWorkersSync
  | TCloudflareSecretsStoreSync
  | TConvexSync
  | TZabbixSync
  | TRailwaySync
  | TChecklySync
  | TSupabaseSync
  | TRundeckSync
  | TPortainerSync
  | TDigitalOceanAppPlatformSync
  | TNetlifySync
  | TNorthflankSync
  | TBitbucketSync
  | TLaravelForgeSync
  | TChefSync
  | TOctopusDeploySync
  | TCircleCISync
  | TAzureEntraIdScimSync
  | TExternalInfisicalSync
  | TOvhSync
  | TDevinSync
  | TOnaSync
  | TTravisCISync
  | TSnowflakeSync
  | TTriggerDevSync
  | THasuraCloudSync
  | TQoverySync
  | TCloud66Sync
  | TSpaceliftSync
  | TDaytonaSync
  | TDenoDeploySync
  | TKeeperSync
  | TJenkinsSync
  | TCoolifySync
  | TBuildkiteSync;

export type TListSecretSyncs = { secretSyncs: TSecretSync[] };

export type TListSecretSyncOptions = { secretSyncOptions: TSecretSyncOption[] };
export type TSecretSyncResponse = { secretSync: TSecretSync };

export type TCreateSecretSyncDTO = DiscriminativePick<
  TSecretSync,
  | "name"
  | "destinationConfig"
  | "description"
  | "connectionId"
  | "syncOptions"
  | "destination"
  | "isAutoSyncEnabled"
> & { environment: string; secretPath: string; includeAllSubFolders?: boolean; projectId: string };

export type TUpdateSecretSyncDTO = Partial<
  Omit<TCreateSecretSyncDTO, "destination" | "projectId">
> & {
  destination: SecretSync;
  syncId: string;
  projectId: string;
};

export type TDeleteSecretSyncDTO = {
  destination: SecretSync;
  syncId: string;
  removeSecrets: boolean;
  projectId: string;
};

export type TTriggerSecretSyncSyncSecretsDTO = {
  destination: SecretSync;
  syncId: string;
  projectId: string;
};

export type TTriggerSecretSyncImportSecretsDTO = {
  destination: SecretSync;
  syncId: string;
  importBehavior: SecretSyncImportBehavior;
  projectId: string;
};

export type TTriggerSecretSyncRemoveSecretsDTO = {
  destination: SecretSync;
  syncId: string;
  projectId: string;
};
