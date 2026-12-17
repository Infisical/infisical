import { AxiosError } from "axios";
import handlebars from "handlebars";

import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { CHEF_SYNC_LIST_OPTION } from "@app/ee/services/secret-sync/chef";
import { chefPreSaveTransformDestinationConfig, ChefSyncFns } from "@app/ee/services/secret-sync/chef/chef-sync-fns";
import { OCI_VAULT_SYNC_LIST_OPTION, OCIVaultSyncFns } from "@app/ee/services/secret-sync/oci-vault";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { BadRequestError } from "@app/lib/errors";
import {
  AWS_PARAMETER_STORE_SYNC_LIST_OPTION,
  AwsParameterStoreSyncFns
} from "@app/services/secret-sync/aws-parameter-store";
import {
  AWS_SECRETS_MANAGER_SYNC_LIST_OPTION,
  AwsSecretsManagerSyncFns
} from "@app/services/secret-sync/aws-secrets-manager";
import { DATABRICKS_SYNC_LIST_OPTION, databricksSyncFactory } from "@app/services/secret-sync/databricks";
import {
  GITHUB_SYNC_LIST_OPTION,
  gitHubPreSaveTransformDestinationConfig,
  GithubSyncFns
} from "@app/services/secret-sync/github";
import { SecretSync, SecretSyncPlanType } from "@app/services/secret-sync/secret-sync-enums";
import { SecretSyncError } from "@app/services/secret-sync/secret-sync-errors";
import {
  TExtendSyncLockForWait,
  TPreSaveTransformDeps,
  TPreSaveTransformDestinationConfigFn,
  TPreSaveTransformDestinationConfigParams,
  TPreSaveTransformSyncOptionsFn,
  TPreSaveTransformSyncOptionsParams,
  TSecretMap,
  TSecretSyncListItem,
  TSecretSyncWithCredentials,
  TSyncSecretsResult
} from "@app/services/secret-sync/secret-sync-types";

import { TAppConnectionDALFactory } from "../app-connection/app-connection-dal";
import { TGitHubAppDALFactory } from "../github-app/github-app-dal";
import { TOidcIssuerServiceFactory } from "../oidc-issuer/oidc-issuer-service";
import { ONEPASS_SYNC_LIST_OPTION, OnePassSyncFns } from "./1password";
import { AwsSecretsManagerSyncMappingBehavior } from "./aws-secrets-manager/aws-secrets-manager-sync-enums";
import { PRESERVE_FOLDER_STRUCTURE_MANY_TO_ONE_MESSAGE } from "./aws-secrets-manager/aws-secrets-manager-sync-schemas";
import { AZURE_APP_CONFIGURATION_SYNC_LIST_OPTION, azureAppConfigurationSyncFactory } from "./azure-app-configuration";
import { AZURE_DEVOPS_SYNC_LIST_OPTION, azureDevOpsSyncFactory } from "./azure-devops";
import {
  AZURE_ENTRA_ID_SCIM_SYNC_LIST_OPTION,
  azureEntraIdScimPreSaveTransformDestinationConfig,
  azureEntraIdScimPreSaveTransformSyncOptions,
  AzureEntraIdScimSyncFns
} from "./azure-entra-id-scim";
import { AZURE_KEY_VAULT_SYNC_LIST_OPTION, azureKeyVaultSyncFactory } from "./azure-key-vault";
import { BITBUCKET_SYNC_LIST_OPTION, BitbucketSyncFns } from "./bitbucket";
import {
  BUILDKITE_SECRET_KEY_RULE,
  BUILDKITE_SYNC_LIST_OPTION,
  BuildkiteSyncFns,
  isValidBuildkiteSecretKey
} from "./buildkite";
import { CAMUNDA_SYNC_LIST_OPTION, camundaSyncFactory } from "./camunda";
import { CHECKLY_SYNC_LIST_OPTION } from "./checkly/checkly-sync-constants";
import { ChecklySyncFns } from "./checkly/checkly-sync-fns";
import { CIRCLECI_SYNC_LIST_OPTION, CircleCISyncFns } from "./circleci";
import { CLOUD66_SYNC_LIST_OPTION, Cloud66SyncFns } from "./cloud66";
import { CLOUDFLARE_PAGES_SYNC_LIST_OPTION } from "./cloudflare-pages/cloudflare-pages-constants";
import { CloudflarePagesSyncFns } from "./cloudflare-pages/cloudflare-pages-fns";
import { CLOUDFLARE_SECRETS_STORE_SYNC_LIST_OPTION, CloudflareSecretsStoreSyncFns } from "./cloudflare-secrets-store";
import { CLOUDFLARE_WORKERS_SYNC_LIST_OPTION, CloudflareWorkersSyncFns } from "./cloudflare-workers";
import { CONVEX_ENV_VAR_NAME_RULE, CONVEX_SYNC_LIST_OPTION, ConvexSyncFns, isValidConvexEnvVarName } from "./convex";
import {
  COOLIFY_ENV_VAR_NAME_RULE,
  COOLIFY_SYNC_LIST_OPTION,
  CoolifySyncFns,
  isValidCoolifyEnvVarName
} from "./coolify";
import { DAYTONA_SYNC_LIST_OPTION, DaytonaSyncFns } from "./daytona";
import { DENO_DEPLOY_SYNC_LIST_OPTION, DenoDeploySyncFns } from "./deno-deploy";
import { DEVIN_SYNC_LIST_OPTION, DevinSyncFns } from "./devin";
import {
  DIGITAL_OCEAN_APP_PLATFORM_SYNC_LIST_OPTION,
  DigitalOceanAppPlatformSyncFns
} from "./digital-ocean-app-platform";
import { EXTERNAL_INFISICAL_SYNC_LIST_OPTION, ExternalInfisicalSyncFns } from "./external-infisical";
import { FLYIO_SYNC_LIST_OPTION, FlyioSyncFns } from "./flyio";
import { GCP_SYNC_LIST_OPTION } from "./gcp";
import { gcpPreSaveTransformDestinationConfig, GcpSyncFns } from "./gcp/gcp-sync-fns";
import { GITLAB_SYNC_LIST_OPTION, GitLabSyncFns } from "./gitlab";
import { HASURA_CLOUD_SYNC_LIST_OPTION } from "./hasura-cloud/hasura-cloud-sync-constants";
import { HasuraCloudSyncFns } from "./hasura-cloud/hasura-cloud-sync-fns";
import { HC_VAULT_SYNC_LIST_OPTION, HCVaultSyncFns } from "./hc-vault";
import { HEROKU_SYNC_LIST_OPTION, HerokuSyncFns } from "./heroku";
import { HUMANITEC_SYNC_LIST_OPTION } from "./humanitec";
import { HumanitecSyncFns } from "./humanitec/humanitec-sync-fns";
import { JENKINS_SYNC_LIST_OPTION, JenkinsSyncFns } from "./jenkins";
import { KEEPER_SYNC_LIST_OPTION, KeeperSyncFns } from "./keeper";
import { LARAVEL_FORGE_SYNC_LIST_OPTION, LaravelForgeSyncFns } from "./laravel-forge";
import { NETLIFY_SYNC_LIST_OPTION, NetlifySyncFns } from "./netlify";
import { NORTHFLANK_SYNC_LIST_OPTION, NorthflankSyncFns } from "./northflank";
import { OCTOPUS_DEPLOY_SYNC_LIST_OPTION, OctopusDeploySyncFns } from "./octopus-deploy";
import { ONA_SYNC_LIST_OPTION, OnaSyncFns } from "./ona";
import { OVH_SYNC_LIST_OPTION, OvhSyncFns } from "./ovh";
import { PORTAINER_SYNC_LIST_OPTION, PortainerSyncFns } from "./portainer";
import { QOVERY_SYNC_LIST_OPTION, QoverySyncFns } from "./qovery";
import { RAILWAY_SYNC_LIST_OPTION } from "./railway/railway-sync-constants";
import { RailwaySyncFns } from "./railway/railway-sync-fns";
import { RENDER_SYNC_LIST_OPTION, RenderSyncFns } from "./render";
import { RUNDECK_SYNC_LIST_OPTION, RundeckSyncFns } from "./rundeck";
import { SECRET_SYNC_NAME_MAP, SECRET_SYNC_PLAN_MAP } from "./secret-sync-maps";
import { getKeyWithSchema, getMirroredFolder, setSecretMapEntry, TSecretSyncPayload } from "./secret-sync-payload";
import { SNOWFLAKE_SYNC_LIST_OPTION, SnowflakeSyncFns } from "./snowflake";
import { SPACELIFT_SYNC_LIST_OPTION, SpaceliftSyncFns } from "./spacelift";
import { SUPABASE_SYNC_LIST_OPTION, SupabaseSyncFns } from "./supabase";
import { TEAMCITY_SYNC_LIST_OPTION, TeamCitySyncFns } from "./teamcity";
import { TERRAFORM_CLOUD_SYNC_LIST_OPTION, TerraformCloudSyncFns } from "./terraform-cloud";
import { TRAVIS_CI_SYNC_LIST_OPTION, TravisCISyncFns } from "./travis-ci";
import { TRIGGER_DEV_SYNC_LIST_OPTION, TriggerDevSyncFns } from "./trigger-dev";
import { VERCEL_SYNC_LIST_OPTION, VercelSyncFns } from "./vercel";
import { WINDMILL_SYNC_LIST_OPTION, WindmillSyncFns } from "./windmill";
import { ZABBIX_SYNC_LIST_OPTION, ZabbixSyncFns } from "./zabbix";

const SECRET_SYNC_LIST_OPTIONS: Record<SecretSync, TSecretSyncListItem> = {
  [SecretSync.AWSParameterStore]: AWS_PARAMETER_STORE_SYNC_LIST_OPTION,
  [SecretSync.AWSSecretsManager]: AWS_SECRETS_MANAGER_SYNC_LIST_OPTION,
  [SecretSync.GitHub]: GITHUB_SYNC_LIST_OPTION,
  [SecretSync.GCPSecretManager]: GCP_SYNC_LIST_OPTION,
  [SecretSync.AzureKeyVault]: AZURE_KEY_VAULT_SYNC_LIST_OPTION,
  [SecretSync.AzureDevOps]: AZURE_DEVOPS_SYNC_LIST_OPTION,
  [SecretSync.AzureAppConfiguration]: AZURE_APP_CONFIGURATION_SYNC_LIST_OPTION,
  [SecretSync.Databricks]: DATABRICKS_SYNC_LIST_OPTION,
  [SecretSync.Humanitec]: HUMANITEC_SYNC_LIST_OPTION,
  [SecretSync.TerraformCloud]: TERRAFORM_CLOUD_SYNC_LIST_OPTION,
  [SecretSync.Camunda]: CAMUNDA_SYNC_LIST_OPTION,
  [SecretSync.Vercel]: VERCEL_SYNC_LIST_OPTION,
  [SecretSync.Windmill]: WINDMILL_SYNC_LIST_OPTION,
  [SecretSync.HCVault]: HC_VAULT_SYNC_LIST_OPTION,
  [SecretSync.TeamCity]: TEAMCITY_SYNC_LIST_OPTION,
  [SecretSync.OCIVault]: OCI_VAULT_SYNC_LIST_OPTION,
  [SecretSync.OnePass]: ONEPASS_SYNC_LIST_OPTION,
  [SecretSync.Heroku]: HEROKU_SYNC_LIST_OPTION,
  [SecretSync.Render]: RENDER_SYNC_LIST_OPTION,
  [SecretSync.Flyio]: FLYIO_SYNC_LIST_OPTION,
  [SecretSync.TriggerDev]: TRIGGER_DEV_SYNC_LIST_OPTION,
  [SecretSync.GitLab]: GITLAB_SYNC_LIST_OPTION,
  [SecretSync.CloudflarePages]: CLOUDFLARE_PAGES_SYNC_LIST_OPTION,
  [SecretSync.CloudflareWorkers]: CLOUDFLARE_WORKERS_SYNC_LIST_OPTION,
  [SecretSync.CloudflareSecretsStore]: CLOUDFLARE_SECRETS_STORE_SYNC_LIST_OPTION,
  [SecretSync.Convex]: CONVEX_SYNC_LIST_OPTION,
  [SecretSync.Supabase]: SUPABASE_SYNC_LIST_OPTION,
  [SecretSync.Rundeck]: RUNDECK_SYNC_LIST_OPTION,
  [SecretSync.Portainer]: PORTAINER_SYNC_LIST_OPTION,
  [SecretSync.Zabbix]: ZABBIX_SYNC_LIST_OPTION,
  [SecretSync.Railway]: RAILWAY_SYNC_LIST_OPTION,
  [SecretSync.Checkly]: CHECKLY_SYNC_LIST_OPTION,
  [SecretSync.DigitalOceanAppPlatform]: DIGITAL_OCEAN_APP_PLATFORM_SYNC_LIST_OPTION,
  [SecretSync.Netlify]: NETLIFY_SYNC_LIST_OPTION,
  [SecretSync.Northflank]: NORTHFLANK_SYNC_LIST_OPTION,
  [SecretSync.Bitbucket]: BITBUCKET_SYNC_LIST_OPTION,
  [SecretSync.LaravelForge]: LARAVEL_FORGE_SYNC_LIST_OPTION,
  [SecretSync.Chef]: CHEF_SYNC_LIST_OPTION,
  [SecretSync.OctopusDeploy]: OCTOPUS_DEPLOY_SYNC_LIST_OPTION,
  [SecretSync.CircleCI]: CIRCLECI_SYNC_LIST_OPTION,
  [SecretSync.AzureEntraIdScim]: AZURE_ENTRA_ID_SCIM_SYNC_LIST_OPTION,
  [SecretSync.ExternalInfisical]: EXTERNAL_INFISICAL_SYNC_LIST_OPTION,
  [SecretSync.OVH]: OVH_SYNC_LIST_OPTION,
  [SecretSync.Devin]: DEVIN_SYNC_LIST_OPTION,
  [SecretSync.Ona]: ONA_SYNC_LIST_OPTION,
  [SecretSync.TravisCI]: TRAVIS_CI_SYNC_LIST_OPTION,
  [SecretSync.Snowflake]: SNOWFLAKE_SYNC_LIST_OPTION,
  [SecretSync.HasuraCloud]: HASURA_CLOUD_SYNC_LIST_OPTION,
  [SecretSync.Qovery]: QOVERY_SYNC_LIST_OPTION,
  [SecretSync.Cloud66]: CLOUD66_SYNC_LIST_OPTION,
  [SecretSync.Spacelift]: SPACELIFT_SYNC_LIST_OPTION,
  [SecretSync.Daytona]: DAYTONA_SYNC_LIST_OPTION,
  [SecretSync.DenoDeploy]: DENO_DEPLOY_SYNC_LIST_OPTION,
  [SecretSync.Keeper]: KEEPER_SYNC_LIST_OPTION,
  [SecretSync.Jenkins]: JENKINS_SYNC_LIST_OPTION,
  [SecretSync.Coolify]: COOLIFY_SYNC_LIST_OPTION,
  [SecretSync.Buildkite]: BUILDKITE_SYNC_LIST_OPTION
};

export const listSecretSyncOptions = () => {
  return Object.values(SECRET_SYNC_LIST_OPTIONS).sort((a, b) => a.name.localeCompare(b.name));
};

const PRE_SAVE_TRANSFORM_SYNC_OPTIONS_MAP: Partial<Record<SecretSync, TPreSaveTransformSyncOptionsFn>> = {
  [SecretSync.AzureEntraIdScim]: azureEntraIdScimPreSaveTransformSyncOptions
};

const PRE_SAVE_TRANSFORM_DESTINATION_CONFIG_MAP: Partial<Record<SecretSync, TPreSaveTransformDestinationConfigFn>> = {
  [SecretSync.AzureEntraIdScim]: azureEntraIdScimPreSaveTransformDestinationConfig,
  [SecretSync.Chef]: chefPreSaveTransformDestinationConfig,
  [SecretSync.GCPSecretManager]: gcpPreSaveTransformDestinationConfig,
  [SecretSync.GitHub]: gitHubPreSaveTransformDestinationConfig
};

// Destinations that refuse some names. A key schema renders the same way for every secret, so one rendered with the
// sync's own environment and the shortest possible key shows whether the destination can ever accept it.
const SECRET_SYNC_KEY_NAME_RULES: Partial<
  Record<SecretSync, { isValidName: (name: string) => boolean; rule: string }>
> = {
  [SecretSync.Convex]: { isValidName: isValidConvexEnvVarName, rule: CONVEX_ENV_VAR_NAME_RULE },
  [SecretSync.Coolify]: { isValidName: isValidCoolifyEnvVarName, rule: COOLIFY_ENV_VAR_NAME_RULE },
  [SecretSync.Buildkite]: { isValidName: isValidBuildkiteSecretKey, rule: BUILDKITE_SECRET_KEY_RULE }
};

export const assertKeySchemaProducesValidNames = ({
  destination,
  keySchema,
  environment
}: {
  destination: SecretSync;
  keySchema?: string;
  environment: string;
}) => {
  const nameRule = SECRET_SYNC_KEY_NAME_RULES[destination];
  if (!nameRule || !keySchema) return;

  const exampleName = getKeyWithSchema({ key: "A", environment, schema: keySchema });

  if (!nameRule.isValidName(exampleName)) {
    throw new BadRequestError({
      message: `Key schema '${keySchema}' produces names ${SECRET_SYNC_NAME_MAP[destination]} rejects in environment '${environment}', such as '${exampleName}'. ${nameRule.rule}`
    });
  }
};

export const preSaveTransformSyncOptions = async (
  destination: SecretSync,
  params: TPreSaveTransformSyncOptionsParams,
  deps: TPreSaveTransformDeps
) => {
  const transform = PRE_SAVE_TRANSFORM_SYNC_OPTIONS_MAP[destination];
  if (!transform) return params.syncOptions;
  return transform(params, deps);
};

export const preSaveTransformDestinationConfig = async (
  destination: SecretSync,
  params: TPreSaveTransformDestinationConfigParams,
  deps: TPreSaveTransformDeps
) => {
  const transform = PRE_SAVE_TRANSFORM_DESTINATION_CONFIG_MAP[destination];
  if (!transform) return params.destinationConfig;
  return transform(params, deps);
};

type TSyncSecretDeps = {
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById" | "update" | "updateById">;
  kmsDataKeyService: TKmsDataKeyService;
  gitHubAppDAL: Pick<TGitHubAppDALFactory, "findOne">;
  instanceConfigService: TInstanceConfigService;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  extendLockForWait?: TExtendSyncLockForWait;
};

// Strip schema from secret keys
const stripSchema = (unprocessedSecretMap: TSecretMap, environment: string, schema?: string): TSecretMap => {
  if (!schema) return unprocessedSecretMap;

  const compiledSchemaPattern = handlebars.compile(schema)({
    secretKey: "{{secretKey}}", // Keep secretKey
    environment
  });

  const parts = compiledSchemaPattern.split("{{secretKey}}");
  const prefix = parts[0];
  const suffix = parts[parts.length - 1];

  const strippedMap: TSecretMap = {};

  for (const [key, value] of Object.entries(unprocessedSecretMap)) {
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) {
      // eslint-disable-next-line no-continue
      continue;
    }

    const strippedKey = key.slice(prefix.length, key.length - suffix.length);
    setSecretMapEntry(strippedMap, strippedKey, value);
  }

  return strippedMap;
};

// Destinations that can write each secret under its folder. Each entry returns why its destination
// config can't, or undefined when it can: Secrets Manager's many-to-one mapping writes every secret
// into one AWS secret.
const FOLDER_STRUCTURE_DESTINATION_MAP: Partial<
  Record<SecretSync, (destinationConfig: Record<string, unknown>) => string | undefined>
> = {
  [SecretSync.AWSParameterStore]: () => undefined,
  [SecretSync.AWSSecretsManager]: (destinationConfig) =>
    destinationConfig.mappingBehavior === AwsSecretsManagerSyncMappingBehavior.OneToOne
      ? undefined
      : PRESERVE_FOLDER_STRUCTURE_MANY_TO_ONE_MESSAGE
};

export const getFolderStructureUnsupportedReason = (destination: SecretSync, destinationConfig: unknown) => {
  const getReason = FOLDER_STRUCTURE_DESTINATION_MAP[destination];
  if (!getReason) return `Preserving folder structure is not supported for ${SECRET_SYNC_NAME_MAP[destination]} syncs.`;

  return getReason(destinationConfig as Record<string, unknown>);
};

// The save-time duplicate check and the sync jobs both ask this, so they agree on whether a sync
// flattens its folders.
export const preservesFolderStructure = ({
  destination,
  destinationConfig,
  includeAllSubFolders,
  syncOptions
}: {
  destination: SecretSync;
  destinationConfig: unknown;
  includeAllSubFolders: boolean;
  syncOptions?: Record<string, unknown>;
}) =>
  includeAllSubFolders &&
  Boolean(syncOptions?.preserveFolderStructure) &&
  !getFolderStructureUnsupportedReason(destination, destinationConfig);

// Checks if a key matches a schema
export const matchesSchema = (
  key: string,
  environment: string,
  schema?: string,
  { mirroredFolders }: { mirroredFolders?: Set<string> } = {}
): boolean => {
  // With folders preserved, a name belongs to the sync only in a folder it mirrors (see
  // mirroredFolders() in secret-sync-payload.ts), and the key schema only names the last segment.
  if (mirroredFolders) {
    return (
      mirroredFolders.has(getMirroredFolder(key)) &&
      matchesSchema(key.substring(key.lastIndexOf("/") + 1), environment, schema)
    );
  }

  if (!schema) return true;

  const compiledSchemaPattern = handlebars.compile(schema)({
    secretKey: "{{secretKey}}", // Keep secretKey
    environment
  });

  // This edge-case shouldn't be possible
  if (!compiledSchemaPattern.includes("{{secretKey}}")) {
    return key === compiledSchemaPattern;
  }

  const parts = compiledSchemaPattern.split("{{secretKey}}");
  const prefix = parts[0];
  const suffix = parts[parts.length - 1];

  if (prefix === "" && suffix === "") return true;

  // Check prefix match
  if (prefix !== "" && !key.startsWith(prefix)) return false;

  // Check suffix match
  if (suffix !== "" && !key.endsWith(suffix)) return false;

  // Ensure key is long enough
  if (key.length < prefix.length + suffix.length) return false;

  // Extract the secretKey portion
  const secretKeyPortion = key.slice(prefix.length, suffix.length > 0 ? key.length - suffix.length : undefined);

  // If the schema uses path separators, the secretKey portion must NOT contain them.
  // This prevents /path/segment/SECRET from matching /path/{{secretKey}}
  if (prefix.includes("/") || suffix.includes("/")) {
    if (secretKeyPortion.includes("/")) {
      return false;
    }
  }

  return true;
};

// Filter only for secrets with keys that match the schema
const filterForSchema = (secretMap: TSecretMap, environment: string, schema?: string): TSecretMap => {
  const filteredMap: TSecretMap = {};

  for (const [key, value] of Object.entries(secretMap)) {
    if (matchesSchema(key, environment, schema)) {
      setSecretMapEntry(filteredMap, key, value);
    }
  }

  return filteredMap;
};

export const SecretSyncFns = {
  syncSecrets: (
    secretSync: TSecretSyncWithCredentials,
    payload: TSecretSyncPayload,
    {
      kmsDataKeyService,
      appConnectionDAL,
      gitHubAppDAL,
      instanceConfigService,
      gatewayConnectionService,
      gatewayRoutingService,
      oidcIssuerService,
      keyStore,
      extendLockForWait
    }: TSyncSecretDeps & { keyStore: Pick<TKeyStoreFactory, "acquireLock"> }
  ): Promise<TSyncSecretsResult | void> => {
    switch (secretSync.destination) {
      case SecretSync.AWSParameterStore:
        return AwsParameterStoreSyncFns.syncSecrets(secretSync, payload, instanceConfigService);
      case SecretSync.AWSSecretsManager:
        return AwsSecretsManagerSyncFns.syncSecrets(secretSync, payload, instanceConfigService);
      case SecretSync.GitHub:
        return GithubSyncFns.syncSecrets(secretSync, payload, gatewayConnectionService, gatewayRoutingService, {
          gitHubAppDAL,
          kmsDataKeyService,
          instanceConfigService
        });
      case SecretSync.GCPSecretManager:
        return GcpSyncFns.syncSecrets(secretSync, payload, {
          appConnectionDAL,
          kmsDataKeyService,
          oidcIssuerService,
          instanceConfigService
        });
      case SecretSync.AzureKeyVault:
        return azureKeyVaultSyncFactory({
          appConnectionDAL,
          kmsDataKeyService,
          gatewayConnectionService,
          gatewayRoutingService,
          oidcIssuerService,
          instanceConfigService
        }).syncSecrets(secretSync, payload);
      case SecretSync.AzureAppConfiguration:
        return azureAppConfigurationSyncFactory({
          appConnectionDAL,
          kmsDataKeyService,
          oidcIssuerService,
          instanceConfigService
        }).syncSecrets(secretSync, payload);
      case SecretSync.AzureDevOps:
        return azureDevOpsSyncFactory({
          appConnectionDAL,
          kmsDataKeyService,
          instanceConfigService,
          oidcIssuerService
        }).syncSecrets(secretSync, payload);
      case SecretSync.Databricks:
        return databricksSyncFactory({
          appConnectionDAL,
          kmsDataKeyService,
          gatewayConnectionService,
          gatewayRoutingService
        }).syncSecrets(secretSync, payload);
      case SecretSync.Humanitec:
        return HumanitecSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.TerraformCloud:
        return TerraformCloudSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Camunda:
        return camundaSyncFactory({
          appConnectionDAL,
          kmsDataKeyService
        }).syncSecrets(secretSync, payload);
      case SecretSync.Heroku:
        return HerokuSyncFns.syncSecrets(secretSync, payload, {
          appConnectionDAL,
          kmsDataKeyService,
          instanceConfigService
        });
      case SecretSync.Vercel:
        return VercelSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Windmill:
        return WindmillSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.HCVault:
        return HCVaultSyncFns.syncSecrets(secretSync, payload, gatewayConnectionService, gatewayRoutingService);
      case SecretSync.TeamCity:
        return TeamCitySyncFns.syncSecrets(secretSync, payload);
      case SecretSync.OCIVault:
        return OCIVaultSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.OnePass:
        return OnePassSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Render:
        return RenderSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Flyio:
        return FlyioSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.TriggerDev:
        return TriggerDevSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.GitLab:
        return GitLabSyncFns.syncSecrets(secretSync, payload, {
          appConnectionDAL,
          kmsDataKeyService,
          instanceConfigService
        });
      case SecretSync.CloudflarePages:
        return CloudflarePagesSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.CloudflareWorkers:
        return CloudflareWorkersSyncFns.syncSecrets(secretSync, payload, { keyStore });
      case SecretSync.CloudflareSecretsStore:
        return CloudflareSecretsStoreSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Convex:
        return ConvexSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Zabbix:
        return ZabbixSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Railway:
        return RailwaySyncFns.syncSecrets(secretSync, payload);
      case SecretSync.HasuraCloud:
        return HasuraCloudSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Checkly:
        return ChecklySyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Supabase:
        return SupabaseSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Rundeck:
        return RundeckSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Portainer:
        return PortainerSyncFns.syncSecrets(secretSync, payload, gatewayConnectionService, gatewayRoutingService);
      case SecretSync.Jenkins:
        return JenkinsSyncFns.syncSecrets(secretSync, payload, gatewayConnectionService, gatewayRoutingService);
      case SecretSync.Coolify:
        return CoolifySyncFns.syncSecrets(secretSync, payload, gatewayConnectionService, gatewayRoutingService);
      case SecretSync.Buildkite:
        return BuildkiteSyncFns.syncSecrets(secretSync, payload, extendLockForWait);
      case SecretSync.DigitalOceanAppPlatform:
        return DigitalOceanAppPlatformSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Netlify:
        return NetlifySyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Northflank:
        return NorthflankSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Bitbucket:
        return BitbucketSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.LaravelForge:
        return LaravelForgeSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Chef:
        return ChefSyncFns.syncSecrets(secretSync, payload, gatewayConnectionService, gatewayRoutingService);
      case SecretSync.OctopusDeploy:
        return OctopusDeploySyncFns.syncSecrets(secretSync, payload);
      case SecretSync.CircleCI:
        return CircleCISyncFns.syncSecrets(secretSync, payload);
      case SecretSync.AzureEntraIdScim:
        return AzureEntraIdScimSyncFns.syncSecrets(secretSync, payload, {
          appConnectionDAL,
          kmsDataKeyService,
          oidcIssuerService
        });
      case SecretSync.ExternalInfisical:
        return ExternalInfisicalSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.OVH:
        return OvhSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Devin:
        return DevinSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Ona:
        return OnaSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.TravisCI:
        return TravisCISyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Snowflake:
        return SnowflakeSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Qovery:
        return QoverySyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Cloud66:
        return Cloud66SyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Spacelift:
        return SpaceliftSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Daytona:
        return DaytonaSyncFns.syncSecrets(secretSync, payload);
      case SecretSync.DenoDeploy:
        return DenoDeploySyncFns.syncSecrets(secretSync, payload);
      case SecretSync.Keeper:
        return KeeperSyncFns.syncSecrets(secretSync, payload);
      default:
        throw new Error(
          `Unhandled sync destination for sync secrets fns: ${(secretSync as TSecretSyncWithCredentials).destination}`
        );
    }
  },
  getSecrets: async (
    secretSync: TSecretSyncWithCredentials,
    {
      kmsDataKeyService,
      appConnectionDAL,
      instanceConfigService,
      gatewayConnectionService,
      gatewayRoutingService,
      oidcIssuerService
    }: TSyncSecretDeps
  ): Promise<TSecretMap> => {
    let secretMap: TSecretMap;
    switch (secretSync.destination) {
      case SecretSync.AWSParameterStore:
        secretMap = await AwsParameterStoreSyncFns.getSecrets(secretSync, instanceConfigService);
        break;
      case SecretSync.AWSSecretsManager:
        secretMap = await AwsSecretsManagerSyncFns.getSecrets(secretSync, instanceConfigService);
        // if many-to-one we don't check for/strip schema, as schema is only applied to the secret name
        if (secretSync.destinationConfig.mappingBehavior === AwsSecretsManagerSyncMappingBehavior.ManyToOne)
          return secretMap;
        break;
      case SecretSync.GitHub:
        secretMap = await GithubSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.GCPSecretManager:
        secretMap = await GcpSyncFns.getSecrets(secretSync, {
          appConnectionDAL,
          kmsDataKeyService,
          oidcIssuerService,
          instanceConfigService
        });
        break;
      case SecretSync.AzureKeyVault:
        secretMap = await azureKeyVaultSyncFactory({
          appConnectionDAL,
          kmsDataKeyService,
          gatewayConnectionService,
          gatewayRoutingService,
          oidcIssuerService,
          instanceConfigService
        }).getSecrets(secretSync);
        break;
      case SecretSync.AzureAppConfiguration:
        secretMap = await azureAppConfigurationSyncFactory({
          appConnectionDAL,
          kmsDataKeyService,
          oidcIssuerService,
          instanceConfigService
        }).getSecrets(secretSync);
        break;
      case SecretSync.AzureDevOps:
        secretMap = await azureDevOpsSyncFactory({
          appConnectionDAL,
          kmsDataKeyService,
          instanceConfigService,
          oidcIssuerService
        }).getSecrets(secretSync);
        break;
      case SecretSync.Databricks:
        return databricksSyncFactory({
          appConnectionDAL,
          kmsDataKeyService,
          gatewayConnectionService,
          gatewayRoutingService
        }).getSecrets(secretSync);
      case SecretSync.Humanitec:
        secretMap = await HumanitecSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.TerraformCloud:
        secretMap = await TerraformCloudSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Camunda:
        secretMap = await camundaSyncFactory({
          appConnectionDAL,
          kmsDataKeyService
        }).getSecrets(secretSync);
        break;
      case SecretSync.Vercel:
        secretMap = await VercelSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Windmill:
        secretMap = await WindmillSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.HCVault:
        secretMap = await HCVaultSyncFns.getSecrets(secretSync, gatewayConnectionService, gatewayRoutingService);
        break;
      case SecretSync.TeamCity:
        secretMap = await TeamCitySyncFns.getSecrets(secretSync);
        break;
      case SecretSync.OCIVault:
        secretMap = await OCIVaultSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.OnePass:
        secretMap = await OnePassSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Heroku:
        secretMap = await HerokuSyncFns.getSecrets(secretSync, {
          appConnectionDAL,
          kmsDataKeyService,
          instanceConfigService
        });
        break;
      case SecretSync.Render:
        secretMap = await RenderSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Flyio:
        secretMap = await FlyioSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.TriggerDev:
        secretMap = await TriggerDevSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.GitLab:
        secretMap = await GitLabSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.CloudflarePages:
        secretMap = await CloudflarePagesSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.CloudflareWorkers:
        secretMap = await CloudflareWorkersSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.CloudflareSecretsStore:
        secretMap = await CloudflareSecretsStoreSyncFns.getSecrets();
        break;
      case SecretSync.Convex:
        secretMap = await ConvexSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Zabbix:
        secretMap = await ZabbixSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Railway:
        secretMap = await RailwaySyncFns.getSecrets(secretSync);
        break;
      case SecretSync.HasuraCloud:
        secretMap = await HasuraCloudSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Checkly:
        secretMap = await ChecklySyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Supabase:
        secretMap = await SupabaseSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Rundeck:
        secretMap = await RundeckSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Portainer:
        secretMap = await PortainerSyncFns.getSecrets(secretSync, gatewayConnectionService, gatewayRoutingService);
        break;
      case SecretSync.Jenkins:
        secretMap = await JenkinsSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Coolify:
        secretMap = await CoolifySyncFns.getSecrets(secretSync, gatewayConnectionService, gatewayRoutingService);
        break;
      case SecretSync.Buildkite:
        secretMap = await BuildkiteSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.DigitalOceanAppPlatform:
        secretMap = await DigitalOceanAppPlatformSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Netlify:
        secretMap = await NetlifySyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Northflank:
        secretMap = await NorthflankSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Bitbucket:
        secretMap = await BitbucketSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.LaravelForge:
        secretMap = await LaravelForgeSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Chef:
        secretMap = await ChefSyncFns.getSecrets(secretSync, gatewayConnectionService, gatewayRoutingService);
        break;
      case SecretSync.OctopusDeploy:
        secretMap = await OctopusDeploySyncFns.getSecrets(secretSync);
        break;
      case SecretSync.CircleCI:
        secretMap = await CircleCISyncFns.getSecrets(secretSync);
        break;
      case SecretSync.AzureEntraIdScim:
        secretMap = await AzureEntraIdScimSyncFns.getSecrets();
        break;
      case SecretSync.ExternalInfisical:
        secretMap = await ExternalInfisicalSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.OVH:
        secretMap = await OvhSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Devin:
        secretMap = await DevinSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Ona:
        secretMap = await OnaSyncFns.getSecrets();
        break;
      case SecretSync.TravisCI:
        secretMap = await TravisCISyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Snowflake:
        secretMap = await SnowflakeSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Qovery:
        secretMap = await QoverySyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Cloud66:
        secretMap = await Cloud66SyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Spacelift:
        secretMap = await SpaceliftSyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Daytona:
        secretMap = await DaytonaSyncFns.getSecrets();
        break;
      case SecretSync.DenoDeploy:
        secretMap = await DenoDeploySyncFns.getSecrets(secretSync);
        break;
      case SecretSync.Keeper:
        secretMap = await KeeperSyncFns.getSecrets(secretSync);
        break;
      default:
        throw new Error(
          `Unhandled sync destination for get secrets fns: ${(secretSync as TSecretSyncWithCredentials).destination}`
        );
    }

    const filtered = filterForSchema(secretMap, secretSync.environment?.slug || "", secretSync.syncOptions.keySchema);
    const stripped = stripSchema(filtered, secretSync.environment?.slug || "", secretSync.syncOptions.keySchema);
    return stripped;
  },
  removeSecrets: (
    secretSync: TSecretSyncWithCredentials,
    payload: TSecretSyncPayload,
    {
      kmsDataKeyService,
      appConnectionDAL,
      gitHubAppDAL,
      instanceConfigService,
      gatewayConnectionService,
      gatewayRoutingService,
      oidcIssuerService,
      extendLockForWait
    }: TSyncSecretDeps
  ): Promise<void> => {
    switch (secretSync.destination) {
      case SecretSync.AWSParameterStore:
        return AwsParameterStoreSyncFns.removeSecrets(secretSync, payload, instanceConfigService);
      case SecretSync.AWSSecretsManager:
        return AwsSecretsManagerSyncFns.removeSecrets(secretSync, payload, instanceConfigService);
      case SecretSync.GitHub:
        return GithubSyncFns.removeSecrets(secretSync, payload, gatewayConnectionService, gatewayRoutingService, {
          gitHubAppDAL,
          kmsDataKeyService,
          instanceConfigService
        });
      case SecretSync.GCPSecretManager:
        return GcpSyncFns.removeSecrets(secretSync, payload, {
          appConnectionDAL,
          kmsDataKeyService,
          oidcIssuerService,
          instanceConfigService
        });
      case SecretSync.AzureKeyVault:
        return azureKeyVaultSyncFactory({
          appConnectionDAL,
          kmsDataKeyService,
          gatewayConnectionService,
          gatewayRoutingService,
          oidcIssuerService,
          instanceConfigService
        }).removeSecrets(secretSync, payload);
      case SecretSync.AzureAppConfiguration:
        return azureAppConfigurationSyncFactory({
          appConnectionDAL,
          kmsDataKeyService,
          oidcIssuerService,
          instanceConfigService
        }).removeSecrets(secretSync, payload);
      case SecretSync.AzureDevOps:
        return azureDevOpsSyncFactory({
          appConnectionDAL,
          kmsDataKeyService,
          instanceConfigService,
          oidcIssuerService
        }).removeSecrets(secretSync);
      case SecretSync.Databricks:
        return databricksSyncFactory({
          appConnectionDAL,
          kmsDataKeyService,
          gatewayConnectionService,
          gatewayRoutingService
        }).removeSecrets(secretSync, payload);
      case SecretSync.Humanitec:
        return HumanitecSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.TerraformCloud:
        return TerraformCloudSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Camunda:
        return camundaSyncFactory({
          appConnectionDAL,
          kmsDataKeyService
        }).removeSecrets(secretSync, payload);
      case SecretSync.Vercel:
        return VercelSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Windmill:
        return WindmillSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.HCVault:
        return HCVaultSyncFns.removeSecrets(secretSync, payload, gatewayConnectionService, gatewayRoutingService);
      case SecretSync.TeamCity:
        return TeamCitySyncFns.removeSecrets(secretSync, payload);
      case SecretSync.OCIVault:
        return OCIVaultSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.OnePass:
        return OnePassSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Heroku:
        return HerokuSyncFns.removeSecrets(secretSync, payload, {
          appConnectionDAL,
          kmsDataKeyService,
          instanceConfigService
        });
      case SecretSync.Render:
        return RenderSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Flyio:
        return FlyioSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.TriggerDev:
        return TriggerDevSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.GitLab:
        return GitLabSyncFns.removeSecrets(secretSync, payload, {
          appConnectionDAL,
          kmsDataKeyService,
          instanceConfigService
        });
      case SecretSync.CloudflarePages:
        return CloudflarePagesSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.CloudflareWorkers:
        return CloudflareWorkersSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.CloudflareSecretsStore:
        return CloudflareSecretsStoreSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Convex:
        return ConvexSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Zabbix:
        return ZabbixSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Railway:
        return RailwaySyncFns.removeSecrets(secretSync, payload);
      case SecretSync.HasuraCloud:
        return HasuraCloudSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Checkly:
        return ChecklySyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Supabase:
        return SupabaseSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Rundeck:
        return RundeckSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Portainer:
        return PortainerSyncFns.removeSecrets(secretSync, payload, gatewayConnectionService, gatewayRoutingService);
      case SecretSync.Jenkins:
        return JenkinsSyncFns.removeSecrets(secretSync, payload, gatewayConnectionService, gatewayRoutingService);
      case SecretSync.Coolify:
        return CoolifySyncFns.removeSecrets(secretSync, payload, gatewayConnectionService, gatewayRoutingService);
      case SecretSync.Buildkite:
        return BuildkiteSyncFns.removeSecrets(secretSync, payload, extendLockForWait);
      case SecretSync.DigitalOceanAppPlatform:
        return DigitalOceanAppPlatformSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Netlify:
        return NetlifySyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Northflank:
        return NorthflankSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Bitbucket:
        return BitbucketSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.LaravelForge:
        return LaravelForgeSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Chef:
        return ChefSyncFns.removeSecrets(secretSync, payload, gatewayConnectionService, gatewayRoutingService);
      case SecretSync.OctopusDeploy:
        return OctopusDeploySyncFns.removeSecrets(secretSync, payload);
      case SecretSync.CircleCI:
        return CircleCISyncFns.removeSecrets(secretSync, payload);
      case SecretSync.AzureEntraIdScim:
        return AzureEntraIdScimSyncFns.removeSecrets();
      case SecretSync.ExternalInfisical:
        return ExternalInfisicalSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.OVH:
        return OvhSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Devin:
        return DevinSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Ona:
        return OnaSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.TravisCI:
        return TravisCISyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Snowflake:
        return SnowflakeSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Qovery:
        return QoverySyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Cloud66:
        return Cloud66SyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Spacelift:
        return SpaceliftSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Daytona:
        return DaytonaSyncFns.removeSecrets(secretSync, payload);
      case SecretSync.DenoDeploy:
        return DenoDeploySyncFns.removeSecrets(secretSync, payload);
      case SecretSync.Keeper:
        return KeeperSyncFns.removeSecrets(secretSync, payload);
      default:
        throw new Error(
          `Unhandled sync destination for remove secrets fns: ${(secretSync as TSecretSyncWithCredentials).destination}`
        );
    }
  }
};

const MAX_MESSAGE_LENGTH = 1024;

export const parseSyncErrorMessage = (err: unknown): string => {
  let errorMessage: string;

  if (err instanceof SecretSyncError) {
    const innerError: Record<string, unknown> | string | undefined =
      err.error instanceof AxiosError
        ? ((err.error.response?.data as Record<string, unknown> | undefined) ?? err.error.message)
        : (err.error as Error)?.message;
    errorMessage = JSON.stringify({
      secretKey: err.secretKey,
      message: err.message || (typeof innerError === "string" ? innerError : undefined) || "An unknown error occurred.",
      error: innerError
    });
  } else if (err instanceof AxiosError) {
    errorMessage = err?.response?.data
      ? JSON.stringify(err?.response?.data)
      : (err?.message ?? "An unknown error occurred.");
  } else {
    errorMessage = (err as Error)?.message || "An unknown error occurred.";
  }

  return errorMessage.length <= MAX_MESSAGE_LENGTH
    ? errorMessage
    : `${errorMessage.substring(0, MAX_MESSAGE_LENGTH - 3)}...`;
};

export const enterpriseSyncCheck = async (
  licenseService: TLicenseService,
  secretSync: SecretSync,
  orgId: string,
  errorMessage: string
) => {
  if (SECRET_SYNC_PLAN_MAP[secretSync] === SecretSyncPlanType.Enterprise) {
    const plan = await licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.EnterpriseSecretSyncs))
      throw new BadRequestError({
        message: errorMessage
      });
  }
};
