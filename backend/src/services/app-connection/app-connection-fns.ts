import { ProjectType, TAppConnections } from "@app/db/schemas";
import {
  TGatewayConnectionService,
  TGatewayPoolMemberFilter,
  TGatewayReadService
} from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService, TKmsDataKeyTransaction } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TUniversalAuthService } from "@app/domains/platform/machine-identities/ce/module";
import {
  ChefConnectionMethod,
  getChefConnectionListItem,
  validateChefConnectionCredentials
} from "@app/ee/services/app-connections/chef";
import {
  getOCIConnectionListItem,
  OCIConnectionMethod,
  validateOCIConnectionCredentials
} from "@app/ee/services/app-connections/oci";
import { getOracleDBConnectionListItem, OracleDBConnectionMethod } from "@app/ee/services/app-connections/oracledb";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { getSecretRotationConnectionApps } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-maps";
import { SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-maps";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError } from "@app/lib/errors";
import { APP_CONNECTION_NAME_MAP, APP_CONNECTION_PLAN_MAP } from "@app/services/app-connection/app-connection-maps";
import {
  transferSqlConnectionCredentialsToPlatform,
  validateSqlConnectionCredentials
} from "@app/services/app-connection/shared/sql";
import { TVenafiTppConnectionConfig } from "@app/services/app-connection/venafi-tpp";
import { DELEGATED_APPROVAL_CONNECTION_MAP } from "@app/services/delegated-approval/delegated-approval-maps";
import { EXTERNAL_MIGRATION_APP_CONNECTIONS } from "@app/services/external-migration/external-migration-map";
import { TGitHubAppDALFactory } from "@app/services/github-app/github-app-dal";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";
import { SECRET_SYNC_CONNECTION_MAP } from "@app/services/secret-sync/secret-sync-maps";

import {
  getOnePassConnectionListItem,
  OnePassConnectionMethod,
  validateOnePassConnectionCredentials
} from "./1password";
import {
  ADCS_KERBEROS_GATEWAY_POOL_FILTER,
  ADCSConnectionMethod,
  getADCSConnectionListItem,
  validateADCSConnectionCredentials
} from "./adcs";
import {
  AnthropicConnectionMethod,
  getAnthropicConnectionListItem,
  validateAnthropicConnectionCredentials
} from "./anthropic";
import { AppConnection, AppConnectionPlanType } from "./app-connection-enums";
import { TAppConnectionServiceFactoryDep } from "./app-connection-service";
import {
  TAppConnection,
  TAppConnectionConfig,
  TAppConnectionConfiguration,
  TAppConnectionCredentialsValidator,
  TAppConnectionTransitionCredentialsToPlatform
} from "./app-connection-types";
import { Auth0ConnectionMethod } from "./auth0";
import { getAuth0ConnectionListItem, validateAuth0ConnectionCredentials } from "./auth0/auth0-connection-fns";
import {
  AwsConnectionMethod,
  getAwsConnectionListItem,
  TAwsConnectionConfig,
  validateAwsConnectionCredentials
} from "./aws";
import { AzureADCSConnectionMethod } from "./azure-adcs";
import {
  getAzureADCSConnectionListItem,
  validateAzureADCSConnectionCredentials
} from "./azure-adcs/azure-adcs-connection-fns";
import {
  AzureAppConfigurationConnectionMethod,
  getAzureAppConfigurationConnectionListItem,
  TAzureAppConfigurationConnectionConfig,
  validateAzureAppConfigurationConnectionCredentials
} from "./azure-app-configuration";
import {
  AzureBlobStorageConnectionMethod,
  getAzureBlobStorageConnectionListItem,
  validateAzureBlobStorageConnectionCredentials
} from "./azure-blob-storage";
import { AzureClientSecretsConnectionMethod, TAzureClientSecretsConnectionConfig } from "./azure-client-secrets";
import {
  getAzureClientSecretsConnectionListItem,
  validateAzureClientSecretsConnectionCredentials
} from "./azure-client-secrets/azure-client-secrets-connection-fns";
import { AzureDevOpsConnectionMethod } from "./azure-devops/azure-devops-enums";
import {
  getAzureDevopsConnectionListItem,
  validateAzureDevOpsConnectionCredentials
} from "./azure-devops/azure-devops-fns";
import { TAzureDevOpsConnectionConfig } from "./azure-devops/azure-devops-types";
import { AzureDnsConnectionMethod } from "./azure-dns/azure-dns-connection-enums";
import {
  getAzureDnsConnectionListItem,
  validateAzureDnsConnectionCredentials
} from "./azure-dns/azure-dns-connection-fns";
import { TAzureDnsConnectionConfig } from "./azure-dns/azure-dns-connection-types";
import {
  AzureEntraIdConnectionMethod,
  getAzureEntraIdConnectionListItem,
  TAzureEntraIdConnectionConfig,
  validateAzureEntraIdConnectionCredentials
} from "./azure-entra-id";
import { AzureKeyVaultConnectionMethod, TAzureKeyVaultConnectionConfig } from "./azure-key-vault";
import {
  getAzureKeyVaultConnectionListItem,
  validateAzureKeyVaultConnectionCredentials
} from "./azure-key-vault/azure-key-vault-connection-fns";
import {
  BitbucketConnectionMethod,
  getBitbucketConnectionListItem,
  validateBitbucketConnectionCredentials
} from "./bitbucket";
import {
  BuildkiteConnectionMethod,
  getBuildkiteConnectionListItem,
  validateBuildkiteConnectionCredentials
} from "./buildkite";
import { CamundaConnectionMethod } from "./camunda";
import { getCamundaConnectionListItem, validateCamundaConnectionCredentials } from "./camunda/camunda-connection-fns";
import { ChecklyConnectionMethod, getChecklyConnectionListItem, validateChecklyConnectionCredentials } from "./checkly";
import {
  CircleCIConnectionMethod,
  getCircleCIConnectionListItem,
  validateCircleCIConnectionCredentials
} from "./circleci";
import {
  ClickHouseConnectionMethod,
  getClickHouseConnectionListItem,
  validateClickHouseConnectionCredentials
} from "./clickhouse";
import {
  Cloud66ConnectionMethod,
  getCloud66ConnectionListItem,
  validateCloud66ConnectionCredentials
} from "./cloud-66";
import { CloudflareConnectionMethod } from "./cloudflare/cloudflare-connection-enum";
import {
  getCloudflareConnectionListItem,
  validateCloudflareConnectionCredentials
} from "./cloudflare/cloudflare-connection-fns";
import { ConvexConnectionMethod, getConvexConnectionListItem, validateConvexConnectionCredentials } from "./convex";
import { CoolifyConnectionMethod, getCoolifyConnectionListItem, validateCoolifyConnectionCredentials } from "./coolify";
import { AppConnectionCredentialRotationStatus } from "./credential-rotation";
import { decryptRotationMessage } from "./credential-rotation/app-connection-credential-rotation-fns";
import { DatabricksConnectionMethod } from "./databricks";
import {
  getDatabricksConnectionListItem,
  validateDatabricksConnectionCredentials
} from "./databricks/databricks-connection-fns";
import { DatadogConnectionMethod, getDatadogConnectionListItem, validateDatadogConnectionCredentials } from "./datadog";
import { DaytonaConnectionMethod, getDaytonaConnectionListItem, validateDaytonaConnectionCredentials } from "./daytona";
import { DbtConnectionMethod, getDbtConnectionListItem, validateDbtConnectionCredentials } from "./dbt";
import {
  DenoDeployConnectionMethod,
  getDenoDeployConnectionListItem,
  validateDenoDeployConnectionCredentials
} from "./deno-deploy";
import { DevinConnectionMethod, getDevinConnectionListItem, validateDevinConnectionCredentials } from "./devin";
import {
  DigiCertConnectionMethod,
  getDigiCertConnectionListItem,
  validateDigiCertConnectionCredentials
} from "./digicert";
import {
  DigitalOceanConnectionMethod,
  getDigitalOceanConnectionListItem,
  validateDigitalOceanConnectionCredentials
} from "./digital-ocean";
import { DNSMadeEasyConnectionMethod } from "./dns-made-easy/dns-made-easy-connection-enum";
import {
  getDNSMadeEasyConnectionListItem,
  validateDNSMadeEasyConnectionCredentials
} from "./dns-made-easy/dns-made-easy-connection-fns";
import { DopplerConnectionMethod, getDopplerConnectionListItem, validateDopplerConnectionCredentials } from "./doppler";
import {
  ExternalInfisicalConnectionMethod,
  getExternalInfisicalConnectionListItem,
  TExternalInfisicalConnectionConfig,
  validateExternalInfisicalConnectionCredentials
} from "./external-infisical";
import {
  F5BigIpConnectionMethod,
  getF5BigIpConnectionListItem,
  validateF5BigIpConnectionCredentials
} from "./f5-big-ip";
import {
  FireworksConnectionMethod,
  getFireworksConnectionListItem,
  validateFireworksConnectionCredentials
} from "./fireworks";
import { FlyioConnectionMethod, getFlyioConnectionListItem, validateFlyioConnectionCredentials } from "./flyio";
import {
  GcpConnectionMethod,
  getGcpConnectionFederatedCredential,
  getGcpConnectionListItem,
  TGcpConnectionConfig,
  TGcpConnectionFederatedCredential,
  validateGcpConnectionCredentials
} from "./gcp";
import {
  getGitHubConnectionListItem,
  GitHubConnectionMethod,
  TGitHubConnectionConfig,
  validateGitHubConnectionCredentials
} from "./github";
import {
  getGitHubIacConnectionListItem,
  GitHubIacConnectionMethod,
  TGitHubIacConnectionConfig,
  validateGitHubIacConnectionCredentials
} from "./github-iac";
import {
  getGitHubRadarConnectionListItem,
  GitHubRadarConnectionMethod,
  TGitHubRadarConnectionConfig,
  validateGitHubRadarConnectionCredentials
} from "./github-radar";
import { GitLabConnectionMethod, TGitLabConnectionConfig } from "./gitlab";
import { getGitLabConnectionListItem, validateGitLabConnectionCredentials } from "./gitlab/gitlab-connection-fns";
import { getGoDaddyConnectionListItem, GoDaddyConnectionMethod, validateGoDaddyConnectionCredentials } from "./godaddy";
import {
  getHasuraCloudConnectionListItem,
  HasuraCloudConnectionMethod,
  validateHasuraCloudConnectionCredentials
} from "./hasura-cloud";
import {
  getHCVaultConnectionListItem,
  HCVaultConnectionMethod,
  validateHCVaultConnectionCredentials
} from "./hc-vault";
import { HerokuConnectionMethod, THerokuConnectionConfig } from "./heroku";
import { getHerokuConnectionListItem, validateHerokuConnectionCredentials } from "./heroku/heroku-connection-fns";
import {
  getHumanitecConnectionListItem,
  HumanitecConnectionMethod,
  validateHumanitecConnectionCredentials
} from "./humanitec";
import { getImpervaConnectionListItem, ImpervaConnectionMethod, validateImpervaConnectionCredentials } from "./imperva";
import {
  getIncidentIoConnectionListItem,
  IncidentIoConnectionMethod,
  validateIncidentIoConnectionCredentials
} from "./incident-io";
import { getJenkinsConnectionListItem, JenkinsConnectionMethod, validateJenkinsConnectionCredentials } from "./jenkins";
import { getJiraConnectionListItem, JiraConnectionMethod, validateJiraConnectionCredentials } from "./jira";
import { getKeeperConnectionListItem, KeeperConnectionMethod, validateKeeperConnectionCredentials } from "./keeper";
import {
  getKempLoadMasterConnectionListItem,
  KempLoadMasterConnectionMethod,
  validateKempLoadMasterConnectionCredentials
} from "./kemp-loadmaster";
import {
  getKubernetesConnectionListItem,
  KubernetesConnectionMethod,
  validateKubernetesConnectionCredentials
} from "./kubernetes";
import {
  getLaravelForgeConnectionListItem,
  LaravelForgeConnectionMethod,
  validateLaravelForgeConnectionCredentials
} from "./laravel-forge";
import { getLdapConnectionListItem, LdapConnectionMethod, validateLdapConnectionCredentials } from "./ldap";
import { getLinearConnectionListItem, LinearConnectionMethod, validateLinearConnectionCredentials } from "./linear";
import { getLiteLLMConnectionListItem, LiteLLMConnectionMethod, validateLiteLLMConnectionCredentials } from "./litellm";
import {
  getMicrosoftIntuneConnectionListItem,
  MicrosoftIntuneConnectionMethod,
  validateMicrosoftIntuneConnectionCredentials
} from "./microsoft-intune";
import { getMongoDBConnectionListItem, MongoDBConnectionMethod, validateMongoDBConnectionCredentials } from "./mongodb";
import { getMsSqlConnectionListItem, MsSqlConnectionMethod } from "./mssql";
import { MySqlConnectionMethod } from "./mysql/mysql-connection-enums";
import { getMySqlConnectionListItem } from "./mysql/mysql-connection-fns";
import { getNetlifyConnectionListItem, validateNetlifyConnectionCredentials } from "./netlify";
import {
  getNetScalerConnectionListItem,
  NetScalerConnectionMethod,
  validateNetScalerConnectionCredentials
} from "./netscaler";
import {
  getNorthflankConnectionListItem,
  NorthflankConnectionMethod,
  validateNorthflankConnectionCredentials
} from "./northflank";
import {
  getNutanixPrismCentralConnectionListItem,
  NutanixPrismCentralConnectionMethod,
  validateNutanixPrismCentralConnectionCredentials
} from "./nutanix-prism-central";
import {
  getOctopusDeployConnectionListItem,
  OctopusDeployConnectionMethod,
  validateOctopusDeployConnectionCredentials
} from "./octopus-deploy";
import { getOktaConnectionListItem, OktaConnectionMethod, validateOktaConnectionCredentials } from "./okta";
import { getOnaConnectionListItem, OnaConnectionMethod, validateOnaConnectionCredentials } from "./ona";
import {
  getOpenRouterConnectionListItem,
  OpenRouterConnectionMethod,
  validateOpenRouterConnectionCredentials
} from "./open-router";
import { getOpenAIConnectionListItem, OpenAIConnectionMethod, validateOpenAIConnectionCredentials } from "./openai";
import { getOvhConnectionListItem, OVHConnectionMethod, validateOvhConnectionCredentials } from "./ovh";
import {
  getPaloAltoNetworksConnectionListItem,
  PaloAltoNetworksConnectionMethod,
  validatePaloAltoNetworksConnectionCredentials
} from "./palo-alto-networks";
import {
  getPortainerConnectionListItem,
  PortainerConnectionMethod,
  validatePortainerConnectionCredentials
} from "./portainer";
import { getPostgresConnectionListItem, PostgresConnectionMethod } from "./postgres";
import {
  getPowerDnsConnectionListItem,
  PowerDnsConnectionMethod,
  validatePowerDnsConnectionCredentials
} from "./powerdns";
import { getQoveryConnectionListItem, QoveryConnectionMethod, validateQoveryConnectionCredentials } from "./qovery";
import { getRailwayConnectionListItem, validateRailwayConnectionCredentials } from "./railway";
import { getRedfishConnectionListItem, RedfishConnectionMethod, validateRedfishConnectionCredentials } from "./redfish";
import { getRedisConnectionListItem, RedisConnectionMethod, validateRedisConnectionCredentials } from "./redis";
import { RenderConnectionMethod } from "./render/render-connection-enums";
import { getRenderConnectionListItem, validateRenderConnectionCredentials } from "./render/render-connection-fns";
import { getRfc2136ConnectionListItem, Rfc2136ConnectionMethod, validateRfc2136ConnectionCredentials } from "./rfc2136";
import { getRundeckConnectionListItem, RundeckConnectionMethod, validateRundeckConnectionCredentials } from "./rundeck";
import {
  getS3CompatibleConnectionListItem,
  S3CompatibleConnectionMethod,
  TS3CompatibleConnectionConfig,
  validateS3CompatibleConnectionCredentials
} from "./s3-compatible";
import {
  getSalesforceConnectionListItem,
  SalesforceConnectionMethod,
  validateSalesforceConnectionCredentials
} from "./salesforce";
import {
  getSentinelOneConnectionListItem,
  SentinelOneConnectionMethod,
  validateSentinelOneConnectionCredentials
} from "./sentinelone";
import {
  getServiceNowConnectionListItem,
  ServiceNowConnectionMethod,
  validateServiceNowConnectionCredentials
} from "./servicenow";
import { getAzureConnectionFederatedCredential } from "./shared/azure/azure-managed-identity-fns";
import { getSmbConnectionListItem, SmbConnectionMethod, validateSmbConnectionCredentials } from "./smb";
import {
  getSnowflakeConnectionListItem,
  SnowflakeConnectionMethod,
  validateSnowflakeConnectionCredentials
} from "./snowflake";
import {
  getSpaceliftConnectionListItem,
  SpaceliftConnectionMethod,
  validateSpaceliftConnectionCredentials
} from "./spacelift";
import { getSshConnectionListItem, SshConnectionMethod, validateSshConnectionCredentials } from "./ssh";
import { StripeConnectionMethod, TStripeConnectionConfig } from "./stripe";
import { getStripeConnectionListItem, validateStripeConnectionCredentials } from "./stripe/stripe-connection-fns";
import {
  getSupabaseConnectionListItem,
  SupabaseConnectionMethod,
  validateSupabaseConnectionCredentials
} from "./supabase";
import {
  getTeamCityConnectionListItem,
  TeamCityConnectionMethod,
  validateTeamCityConnectionCredentials
} from "./teamcity";
import {
  getTerraformCloudConnectionListItem,
  TerraformCloudConnectionMethod,
  validateTerraformCloudConnectionCredentials
} from "./terraform-cloud";
import {
  getTravisCIConnectionListItem,
  TravisCIConnectionMethod,
  validateTravisCIConnectionCredentials
} from "./travis-ci";
import {
  getTriggerDevConnectionListItem,
  TriggerDevConnectionMethod,
  validateTriggerDevConnectionCredentials
} from "./trigger-dev";
import { UltraDNSConnectionMethod } from "./ultradns/ultradns-connection-enum";
import {
  getUltraDNSConnectionListItem,
  validateUltraDNSConnectionCredentials
} from "./ultradns/ultradns-connection-fns";
import { getVenafiConnectionListItem, validateVenafiConnectionCredentials, VenafiConnectionMethod } from "./venafi";
import {
  getVenafiTppConnectionListItem,
  validateVenafiTppConnectionCredentials,
  VenafiTppConnectionMethod
} from "./venafi-tpp";
import { VercelConnectionMethod } from "./vercel";
import { getVercelConnectionListItem, validateVercelConnectionCredentials } from "./vercel/vercel-connection-fns";
import {
  getWindmillConnectionListItem,
  validateWindmillConnectionCredentials,
  WindmillConnectionMethod
} from "./windmill";
import { getWinRMConnectionListItem, validateWinRMConnectionCredentials, WinRMConnectionMethod } from "./winrm";
import { getZabbixConnectionListItem, validateZabbixConnectionCredentials, ZabbixConnectionMethod } from "./zabbix";
import { getZeroSslConnectionListItem, validateZeroSslConnectionCredentials, ZeroSslConnectionMethod } from "./zerossl";

export type TCipherPairSource = Pick<TKmsDataKeyTransaction, "createCipherPairWithDataKey">;

const SECRET_SYNC_APP_CONNECTION_MAP = Object.fromEntries(
  Object.entries(SECRET_SYNC_CONNECTION_MAP).map(([key, value]) => [value, key])
);

const SECRET_ROTATION_APP_CONNECTION_MAP = Object.fromEntries(
  Object.values(SecretRotation).flatMap((type) => getSecretRotationConnectionApps(type).map((app) => [app, type]))
);

const SECRET_SCANNING_APP_CONNECTION_MAP = Object.fromEntries(
  Object.entries(SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP).map(([key, value]) => [value, key])
);

// scott: ideally this would be derived from a utilized map like the above
const PKI_APP_CONNECTIONS = [
  AppConnection.AWS,
  AppConnection.GCP,
  AppConnection.Cloudflare,
  AppConnection.AzureADCS,
  AppConnection.ADCS,
  AppConnection.AzureKeyVault,
  AppConnection.Chef,
  AppConnection.DNSMadeEasy,
  AppConnection.UltraDNS,
  AppConnection.AzureDNS,
  AppConnection.PowerDns,
  AppConnection.Rfc2136,
  AppConnection.Venafi,
  AppConnection.VenafiTpp,
  AppConnection.NetScaler,
  AppConnection.PaloAltoNetworks,
  AppConnection.KempLoadMaster,
  AppConnection.Imperva,
  AppConnection.DigiCert,
  AppConnection.F5BigIp,
  AppConnection.GoDaddy,
  AppConnection.ZeroSSL,
  AppConnection.SSH,
  AppConnection.WinRM,
  AppConnection.LDAP,
  AppConnection.NutanixPrismCentral,
  AppConnection.MicrosoftIntune,
  AppConnection.Kubernetes
];

const DELEGATED_APPROVAL_POLICY_APP_CONNECTION_MAP = Object.fromEntries(
  Object.entries(DELEGATED_APPROVAL_CONNECTION_MAP).map(([key, value]) => [value, key])
);

const AGENT_VAULT_APP_CONNECTIONS = [AppConnection.AWS];

const PAM_APP_CONNECTIONS = [
  AppConnection.Jira,
  AppConnection.IncidentIo,
  AppConnection.SentinelOne,
  AppConnection.Linear
];

export const isAppConnectionAllowedInProject = (app: AppConnection, projectType?: ProjectType) => {
  switch (projectType) {
    case ProjectType.SecretManager:
      return (
        Boolean(SECRET_SYNC_APP_CONNECTION_MAP[app]) ||
        Boolean(SECRET_ROTATION_APP_CONNECTION_MAP[app]) ||
        EXTERNAL_MIGRATION_APP_CONNECTIONS.includes(app) ||
        Boolean(DELEGATED_APPROVAL_POLICY_APP_CONNECTION_MAP[app])
      );
    case ProjectType.SecretScanning:
      return Boolean(SECRET_SCANNING_APP_CONNECTION_MAP[app]);
    case ProjectType.CertificateManager:
      return PKI_APP_CONNECTIONS.includes(app);
    case ProjectType.KMS:
      return false;
    case ProjectType.PAM:
      return PAM_APP_CONNECTIONS.includes(app);
    case ProjectType.AgentVault:
      return AGENT_VAULT_APP_CONNECTIONS.includes(app);
    case ProjectType.IacManagement:
      return app === AppConnection.GitHubIac;
    default:
      return true;
  }
};

// Products whose allowed connection types are also enforced on create. Other products only use them to filter the picker.
// Add a product only once nothing creates other connection types in it through the API.
export const PROJECT_TYPES_ENFORCING_APP_CONNECTION_TYPES = [ProjectType.AgentVault];

export const listAppConnectionOptions = async (
  instanceConfigService: TInstanceConfigService,
  projectType?: ProjectType
) => {
  const {
    INF_APP_CONNECTION_AWS_ACCESS_KEY_ID,
    INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID,
    INF_APP_CONNECTION_GITHUB_APP_SLUG,
    INF_APP_CONNECTION_GITHUB_RADAR_APP_SLUG,
    INF_APP_CONNECTION_GITHUB_IAC_APP_SLUG,
    INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID,
    INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID,
    INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID,
    INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID,
    INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID,
    INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_ID,
    INF_APP_CONNECTION_STRIPE_OAUTH_CLIENT_ID,
    INF_APP_CONNECTION_STRIPE_OAUTH_AUTHORIZE_URL
  } = await instanceConfigService.getOverridableEnv();

  return [
    getAwsConnectionListItem({ INF_APP_CONNECTION_AWS_ACCESS_KEY_ID }),
    getGitHubConnectionListItem({ INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID, INF_APP_CONNECTION_GITHUB_APP_SLUG }),
    getGitHubRadarConnectionListItem({ INF_APP_CONNECTION_GITHUB_RADAR_APP_SLUG }),
    getGitHubIacConnectionListItem({ INF_APP_CONNECTION_GITHUB_IAC_APP_SLUG }),
    getGcpConnectionListItem(),
    getAzureKeyVaultConnectionListItem({ INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID }),
    getAzureAppConfigurationConnectionListItem({ INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID }),
    getAzureDevopsConnectionListItem({ INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID }),
    getAzureADCSConnectionListItem(),
    getADCSConnectionListItem(),
    getWinRMConnectionListItem(),
    getDatabricksConnectionListItem(),
    getHumanitecConnectionListItem(),
    getTerraformCloudConnectionListItem(),
    getVercelConnectionListItem(),
    getPostgresConnectionListItem(),
    getMsSqlConnectionListItem(),
    getMySqlConnectionListItem(),
    getCamundaConnectionListItem(),
    getAzureClientSecretsConnectionListItem({ INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID }),
    getWindmillConnectionListItem(),
    getAuth0ConnectionListItem(),
    getHCVaultConnectionListItem(),
    getLdapConnectionListItem(),
    getTeamCityConnectionListItem(),
    getOCIConnectionListItem(),
    getOracleDBConnectionListItem(),
    getOnePassConnectionListItem(),
    getHerokuConnectionListItem({ INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_ID }),
    getHasuraCloudConnectionListItem(),
    getRenderConnectionListItem(),
    getLaravelForgeConnectionListItem(),
    getOctopusDeployConnectionListItem(),
    getFlyioConnectionListItem(),
    getTriggerDevConnectionListItem(),
    getGitLabConnectionListItem({ INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID }),
    getCloudflareConnectionListItem(),
    getDNSMadeEasyConnectionListItem(),
    getUltraDNSConnectionListItem(),
    getAzureDnsConnectionListItem(),
    getZabbixConnectionListItem(),
    getRailwayConnectionListItem(),
    getBitbucketConnectionListItem(),
    getChecklyConnectionListItem(),
    getSupabaseConnectionListItem(),
    getDigitalOceanConnectionListItem(),
    getNetlifyConnectionListItem(),
    getNorthflankConnectionListItem(),
    getOktaConnectionListItem(),
    getRedisConnectionListItem(),
    getMongoDBConnectionListItem(),
    getChefConnectionListItem(),
    getSshConnectionListItem(),
    getDbtConnectionListItem(),
    getSmbConnectionListItem(),
    getOpenRouterConnectionListItem(),
    getOpenAIConnectionListItem(),
    getAnthropicConnectionListItem(),
    getDevinConnectionListItem(),
    getCircleCIConnectionListItem(),
    getCloud66ConnectionListItem(),
    getAzureEntraIdConnectionListItem(),
    getMicrosoftIntuneConnectionListItem(),
    getVenafiConnectionListItem(),
    getVenafiTppConnectionListItem(),
    getExternalInfisicalConnectionListItem(),
    getDopplerConnectionListItem(),
    getNetScalerConnectionListItem(),
    getPaloAltoNetworksConnectionListItem(),
    getKempLoadMasterConnectionListItem(),
    getImpervaConnectionListItem(),
    getOvhConnectionListItem(),
    getOnaConnectionListItem(),
    getDigiCertConnectionListItem(),
    getGoDaddyConnectionListItem(),
    getZeroSslConnectionListItem(),
    getTravisCIConnectionListItem(),
    getSalesforceConnectionListItem(),
    getSnowflakeConnectionListItem(),
    getDatadogConnectionListItem(),
    getF5BigIpConnectionListItem(),
    getConvexConnectionListItem(),
    getRundeckConnectionListItem(),
    getPortainerConnectionListItem(),
    getJenkinsConnectionListItem(),
    getCoolifyConnectionListItem(),
    getBuildkiteConnectionListItem(),
    getQoveryConnectionListItem(),
    getLiteLLMConnectionListItem(),
    getFireworksConnectionListItem(),
    getNutanixPrismCentralConnectionListItem(),
    getPowerDnsConnectionListItem(),
    getSpaceliftConnectionListItem(),
    getDaytonaConnectionListItem(),
    getDenoDeployConnectionListItem(),
    getStripeConnectionListItem({
      INF_APP_CONNECTION_STRIPE_OAUTH_CLIENT_ID,
      INF_APP_CONNECTION_STRIPE_OAUTH_AUTHORIZE_URL
    }),
    getKeeperConnectionListItem(),
    getRedfishConnectionListItem(),
    getServiceNowConnectionListItem(),
    getS3CompatibleConnectionListItem(),
    getAzureBlobStorageConnectionListItem(),
    getJiraConnectionListItem(),
    getClickHouseConnectionListItem(),
    getIncidentIoConnectionListItem(),
    getSentinelOneConnectionListItem(),
    getLinearConnectionListItem(),
    getRfc2136ConnectionListItem(),
    getKubernetesConnectionListItem()
  ]
    .filter((option) => isAppConnectionAllowedInProject(option.app, projectType))
    .sort((a, b) => a.name.localeCompare(b.name));
};

export const encryptAppConnectionCredentials = async ({
  orgId,
  credentials,
  kmsDataKeyService,
  projectId
}: {
  orgId: string;
  credentials: TAppConnection["credentials"];
  kmsDataKeyService: TCipherPairSource;
  projectId: string | null | undefined;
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

  const { cipherTextBlob: encryptedCredentialsBlob } = encryptor({
    plainText: Buffer.from(JSON.stringify(credentials))
  });

  return encryptedCredentialsBlob;
};

export const decryptAppConnectionCredentials = async ({
  orgId,
  encryptedCredentials,
  kmsDataKeyService,
  projectId
}: {
  orgId: string;
  encryptedCredentials: Buffer;
  kmsDataKeyService: TCipherPairSource;
  projectId: string | null | undefined;
}) => {
  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey(
    projectId
      ? { type: KmsDataKey.SecretManager, projectId }
      : {
          type: KmsDataKey.Organization,
          orgId
        }
  );

  const decryptedPlainTextBlob = decryptor({
    cipherTextBlob: encryptedCredentials
  });

  return JSON.parse(decryptedPlainTextBlob.toString()) as TAppConnection["credentials"];
};

export const encryptAppConnectionConfiguration = async ({
  orgId,
  configuration,
  kmsDataKeyService,
  projectId
}: {
  orgId: string;
  configuration: TAppConnectionConfiguration;
  kmsDataKeyService: TCipherPairSource;
  projectId: string | null | undefined;
}) => {
  if (!configuration) return null;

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

  const { cipherTextBlob: encryptedConfigurationBlob } = encryptor({
    plainText: Buffer.from(JSON.stringify(configuration))
  });

  return encryptedConfigurationBlob;
};

export const decryptAppConnectionConfiguration = async ({
  orgId,
  encryptedConfiguration,
  kmsDataKeyService,
  projectId
}: {
  orgId: string;
  encryptedConfiguration: Buffer | null | undefined;
  kmsDataKeyService: TCipherPairSource;
  projectId: string | null | undefined;
}): Promise<TAppConnectionConfiguration> => {
  if (!encryptedConfiguration) return undefined;

  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey(
    projectId
      ? { type: KmsDataKey.SecretManager, projectId }
      : {
          type: KmsDataKey.Organization,
          orgId
        }
  );

  const decryptedPlainTextBlob = decryptor({
    cipherTextBlob: encryptedConfiguration
  });

  return JSON.parse(decryptedPlainTextBlob.toString()) as TAppConnectionConfiguration;
};

export const validateAppConnectionCredentials = async (
  appConnection: TAppConnectionConfig,
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >,
  gatewayReadService: Pick<TGatewayReadService, "getGatewayById">,
  deps: {
    universalAuthService: Pick<TUniversalAuthService, "clientIdExists">;
    gitHubAppDAL: Pick<TGitHubAppDALFactory, "findOne">;
    kmsDataKeyService: TKmsDataKeyService;
    instanceConfigService: TInstanceConfigService;
    keyStore: Pick<TKeyStoreFactory, "setItemWithExpiryNX">;
    oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
    actorId?: string;
  }
): Promise<TAppConnection["credentials"]> => {
  const VALIDATE_APP_CONNECTION_CREDENTIALS_MAP: Record<AppConnection, TAppConnectionCredentialsValidator> = {
    [AppConnection.AWS]: ((config: TAppConnectionConfig) =>
      validateAwsConnectionCredentials(
        config as TAwsConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.Databricks]: validateDatabricksConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.GitHub]: ((config: TAppConnectionConfig, gw) =>
      validateGitHubConnectionCredentials(config as TGitHubConnectionConfig, gw, {
        gitHubAppDAL: deps.gitHubAppDAL,
        kmsDataKeyService: deps.kmsDataKeyService,
        instanceConfigService: deps.instanceConfigService
      })) as TAppConnectionCredentialsValidator,
    [AppConnection.GitHubRadar]: ((config: TAppConnectionConfig) =>
      validateGitHubRadarConnectionCredentials(
        config as TGitHubRadarConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.GitHubIac]: ((config: TAppConnectionConfig) =>
      validateGitHubIacConnectionCredentials(
        config as TGitHubIacConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.GCP]: ((config: TAppConnectionConfig) =>
      validateGcpConnectionCredentials(
        config as TGcpConnectionConfig,
        deps.oidcIssuerService,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.AzureKeyVault]: ((config: TAppConnectionConfig) =>
      validateAzureKeyVaultConnectionCredentials(
        config as TAzureKeyVaultConnectionConfig,
        deps.oidcIssuerService,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.AzureAppConfiguration]: ((config: TAppConnectionConfig) =>
      validateAzureAppConfigurationConnectionCredentials(
        config as TAzureAppConfigurationConnectionConfig,
        deps.instanceConfigService,
        deps.oidcIssuerService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.AzureClientSecrets]: ((config: TAppConnectionConfig) =>
      validateAzureClientSecretsConnectionCredentials(
        config as TAzureClientSecretsConnectionConfig,
        deps.instanceConfigService,
        deps.oidcIssuerService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.AzureDevOps]: ((config: TAppConnectionConfig) =>
      validateAzureDevOpsConnectionCredentials(
        config as TAzureDevOpsConnectionConfig,
        deps.instanceConfigService,
        deps.oidcIssuerService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.AzureADCS]: validateAzureADCSConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.ADCS]: validateADCSConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.WinRM]: validateWinRMConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Humanitec]: validateHumanitecConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Postgres]: validateSqlConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.MsSql]: validateSqlConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.MySql]: validateSqlConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Camunda]: validateCamundaConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Vercel]: validateVercelConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.TerraformCloud]: validateTerraformCloudConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Auth0]: validateAuth0ConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Windmill]: validateWindmillConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.HCVault]: validateHCVaultConnectionCredentials as unknown as TAppConnectionCredentialsValidator,
    [AppConnection.LDAP]: validateLdapConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.TeamCity]: validateTeamCityConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.OCI]: validateOCIConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.OracleDB]: validateSqlConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.OnePass]: validateOnePassConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Heroku]: ((config: TAppConnectionConfig) =>
      validateHerokuConnectionCredentials(
        config as THerokuConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.HasuraCloud]: validateHasuraCloudConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Render]: validateRenderConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.LaravelForge]: validateLaravelForgeConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Flyio]: validateFlyioConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.TriggerDev]: validateTriggerDevConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.GitLab]: ((config: TAppConnectionConfig) =>
      validateGitLabConnectionCredentials(
        config as TGitLabConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.Cloudflare]: validateCloudflareConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.DNSMadeEasy]: validateDNSMadeEasyConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.UltraDNS]: validateUltraDNSConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.AzureDNS]: ((config: TAppConnectionConfig) =>
      validateAzureDnsConnectionCredentials(
        config as TAzureDnsConnectionConfig,
        deps.oidcIssuerService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.Zabbix]: validateZabbixConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Railway]: validateRailwayConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Bitbucket]: validateBitbucketConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Checkly]: validateChecklyConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Supabase]: validateSupabaseConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.DigitalOcean]: validateDigitalOceanConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Netlify]: validateNetlifyConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Northflank]: validateNorthflankConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Okta]: validateOktaConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Chef]: validateChefConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Redis]: validateRedisConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.MongoDB]: validateMongoDBConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.OctopusDeploy]: validateOctopusDeployConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.SSH]: validateSshConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Dbt]: validateDbtConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.SMB]: validateSmbConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.OpenRouter]: validateOpenRouterConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.OpenAI]: validateOpenAIConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Anthropic]: validateAnthropicConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Devin]: validateDevinConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.CircleCI]: validateCircleCIConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Cloud66]: validateCloud66ConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.AzureEntraId]: ((config: TAppConnectionConfig) =>
      validateAzureEntraIdConnectionCredentials(
        config as TAzureEntraIdConnectionConfig,
        deps.oidcIssuerService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.MicrosoftIntune]: validateMicrosoftIntuneConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Venafi]: validateVenafiConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.VenafiTpp]: ((config: TAppConnectionConfig) =>
      validateVenafiTppConnectionCredentials(
        config as TVenafiTppConnectionConfig,
        gatewayConnectionService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.NetScaler]: validateNetScalerConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.PaloAltoNetworks]:
      validatePaloAltoNetworksConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.KempLoadMaster]: validateKempLoadMasterConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Imperva]: validateImpervaConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Ona]: validateOnaConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.TravisCI]: validateTravisCIConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.ExternalInfisical]: ((config: TAppConnectionConfig) =>
      validateExternalInfisicalConnectionCredentials(
        config as TExternalInfisicalConnectionConfig,
        deps.universalAuthService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.Doppler]: validateDopplerConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Salesforce]: validateSalesforceConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.OVH]: validateOvhConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.DigiCert]: validateDigiCertConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.GoDaddy]: validateGoDaddyConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.ZeroSSL]: validateZeroSslConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Snowflake]: validateSnowflakeConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Datadog]: validateDatadogConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.F5BigIp]: validateF5BigIpConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Convex]: validateConvexConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Rundeck]: validateRundeckConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Portainer]: validatePortainerConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Jenkins]: validateJenkinsConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Coolify]: validateCoolifyConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Buildkite]: validateBuildkiteConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Qovery]: validateQoveryConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.LiteLLM]: validateLiteLLMConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Fireworks]: validateFireworksConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.NutanixPrismCentral]:
      validateNutanixPrismCentralConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.PowerDns]: validatePowerDnsConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Spacelift]: validateSpaceliftConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Daytona]: validateDaytonaConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.DenoDeploy]: validateDenoDeployConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Stripe]: ((config: TAppConnectionConfig) =>
      validateStripeConnectionCredentials(
        config as TStripeConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.Keeper]: validateKeeperConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Redfish]: validateRedfishConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.ServiceNow]: validateServiceNowConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.S3Compatible]: ((config: TAppConnectionConfig) =>
      validateS3CompatibleConnectionCredentials(
        config as TS3CompatibleConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnection.AzureBlobStorage]:
      validateAzureBlobStorageConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Jira]: validateJiraConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.ClickHouse]: validateClickHouseConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.IncidentIo]: validateIncidentIoConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.SentinelOne]: validateSentinelOneConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Linear]: validateLinearConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Rfc2136]: validateRfc2136ConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnection.Kubernetes]: validateKubernetesConnectionCredentials as TAppConnectionCredentialsValidator
  };

  return VALIDATE_APP_CONNECTION_CREDENTIALS_MAP[appConnection.app](
    appConnection,
    gatewayConnectionService,
    gatewayReadService
  );
};

export const getAppConnectionMethodName = (method: TAppConnection["method"], app?: AppConnection) => {
  // ADCS shares the "username-password" value with other apps, but that method signs in with NTLM.
  if (app === AppConnection.ADCS && method === ADCSConnectionMethod.UsernamePassword) return "NTLM";

  switch (method) {
    case GitHubConnectionMethod.App:
    case GitHubRadarConnectionMethod.App:
    case GitHubIacConnectionMethod.App:
      return "GitHub App";
    case GitHubConnectionMethod.Pat:
    case OnaConnectionMethod.PersonalAccessToken:
    case ConvexConnectionMethod.PersonalAccessToken:
    case Cloud66ConnectionMethod.AccessToken:
      return "Personal Access Token";
    case AzureKeyVaultConnectionMethod.OAuth:
    case AzureAppConfigurationConnectionMethod.OAuth:
    case AzureClientSecretsConnectionMethod.OAuth:
    case GitHubConnectionMethod.OAuth:
    case AzureDevOpsConnectionMethod.OAuth:
    case HerokuConnectionMethod.OAuth:
    case GitLabConnectionMethod.OAuth:
    case VenafiTppConnectionMethod.OAuth:
    case StripeConnectionMethod.OAuth:
      return "OAuth";
    case HerokuConnectionMethod.AuthToken:
      return "Auth Token";
    case AwsConnectionMethod.AccessKey:
    case OCIConnectionMethod.AccessKey:
    case S3CompatibleConnectionMethod.AccessKey:
    case AzureBlobStorageConnectionMethod.AccessKey:
      return "Access Key";
    case AwsConnectionMethod.AssumeRole:
      return "Assume Role";
    case GcpConnectionMethod.ServiceAccountImpersonation:
      return "Service Account Impersonation";
    case GcpConnectionMethod.WorkloadIdentityFederation:
      return "Workload Identity Federation";
    case DatabricksConnectionMethod.ServicePrincipal:
      return "Service Principal";
    case CamundaConnectionMethod.ClientCredentials:
      return "Client Credentials";
    case HumanitecConnectionMethod.ApiToken:
    case TerraformCloudConnectionMethod.ApiToken:
    case VercelConnectionMethod.ApiToken:
    case OnePassConnectionMethod.ApiToken:
    case CloudflareConnectionMethod.APIToken:
    case BitbucketConnectionMethod.ApiToken:
    case ZabbixConnectionMethod.ApiToken:
    case DigitalOceanConnectionMethod.ApiToken:
    case NorthflankConnectionMethod.ApiToken:
    case OktaConnectionMethod.ApiToken:
    case LaravelForgeConnectionMethod.ApiToken:
    case DbtConnectionMethod.ApiToken:
    case CircleCIConnectionMethod.ApiToken:
    case TravisCIConnectionMethod.ApiToken:
    case RundeckConnectionMethod.ApiToken:
    case PortainerConnectionMethod.ApiToken:
    case JenkinsConnectionMethod.ApiToken:
    case CoolifyConnectionMethod.ApiToken:
    case BuildkiteConnectionMethod.ApiToken:
    case DatadogConnectionMethod.Token:
    case JiraConnectionMethod.ApiToken:
    case SentinelOneConnectionMethod.ApiToken:
      return "API Token";
    case JiraConnectionMethod.PersonalAccessToken:
      return "Personal Access Token";
    case DNSMadeEasyConnectionMethod.APIKeySecret:
    case SpaceliftConnectionMethod.ApiKeySecret:
      return "API Key & Secret";
    case AzureDnsConnectionMethod.ClientSecret:
    case AzureEntraIdConnectionMethod.ClientSecret:
    case MicrosoftIntuneConnectionMethod.ClientSecret:
    case AzureBlobStorageConnectionMethod.ClientSecret:
      return "Client Secret";
    case PostgresConnectionMethod.UsernameAndPassword:
    case MsSqlConnectionMethod.UsernameAndPassword:
    case MySqlConnectionMethod.UsernameAndPassword:
    case OracleDBConnectionMethod.UsernameAndPassword:
    case UltraDNSConnectionMethod.UsernamePassword:
    case AzureADCSConnectionMethod.UsernamePassword:
    case WinRMConnectionMethod.UsernamePassword:
    case RedisConnectionMethod.UsernameAndPassword:
    case MongoDBConnectionMethod.UsernameAndPassword:
    case ClickHouseConnectionMethod.UsernameAndPassword:
      return "Username & Password";
    case SnowflakeConnectionMethod.UsernameAndToken:
      return "Username & Token";
    case WindmillConnectionMethod.AccessToken:
    case HCVaultConnectionMethod.AccessToken:
    case TeamCityConnectionMethod.AccessToken:
    case AzureDevOpsConnectionMethod.AccessToken:
    case FlyioConnectionMethod.AccessToken:
    case DenoDeployConnectionMethod.AccessToken:
    case HasuraCloudConnectionMethod.AccessToken:
      return "Access Token";
    case Auth0ConnectionMethod.ClientCredentials:
    case SalesforceConnectionMethod.ClientCredentials:
      return "Client Credentials";
    case HCVaultConnectionMethod.AppRole:
      return "App Role";
    case LdapConnectionMethod.SimpleBind:
      return "Simple Bind";
    case SshConnectionMethod.Password:
      return "Password";
    case SshConnectionMethod.SshKey:
      return "SSH Key";
    case SmbConnectionMethod.Credentials:
      return "Credentials";
    case VenafiConnectionMethod.ApiKey:
    case RenderConnectionMethod.ApiKey:
    case ChecklyConnectionMethod.ApiKey:
    case OctopusDeployConnectionMethod.ApiKey:
    case OpenRouterConnectionMethod.ApiKey:
    case OpenAIConnectionMethod.ApiKey:
    case AnthropicConnectionMethod.ApiKey:
    case LiteLLMConnectionMethod.ApiKey:
    case FireworksConnectionMethod.ApiKey:
    case DevinConnectionMethod.ApiKey:
    case DigiCertConnectionMethod.ApiKey:
    case GoDaddyConnectionMethod.ApiKey:
    case ZeroSslConnectionMethod.ApiKey:
    case TriggerDevConnectionMethod.ApiKey:
    case DatadogConnectionMethod.ApiKey:
    case NutanixPrismCentralConnectionMethod.ApiKey:
    case PowerDnsConnectionMethod.ApiKey:
    case DaytonaConnectionMethod.ApiKey:
    case ImpervaConnectionMethod.ApiKey:
    case KeeperConnectionMethod.ApiKey:
    case IncidentIoConnectionMethod.ApiKey:
    case LinearConnectionMethod.ApiKey:
      return "API Key";
    case ChefConnectionMethod.UserKey:
      return "User Key";
    case Rfc2136ConnectionMethod.TsigKey:
      return "TSIG Key";
    case QoveryConnectionMethod.AccessToken:
    case SupabaseConnectionMethod.AccessToken:
      return "Access Token";
    case NetScalerConnectionMethod.BasicAuth:
    case PaloAltoNetworksConnectionMethod.BasicAuth:
    case KempLoadMasterConnectionMethod.BasicAuth:
    case F5BigIpConnectionMethod.BasicAuth:
    case NutanixPrismCentralConnectionMethod.BasicAuth:
    case RedfishConnectionMethod.BasicAuth:
    case ServiceNowConnectionMethod.BasicAuth:
      return "Basic Auth";
    case ExternalInfisicalConnectionMethod.MachineIdentityUniversalAuth:
      return "Machine Identity - Universal Auth";
    case DopplerConnectionMethod.ApiToken:
      return "API Token";
    case OVHConnectionMethod.Certificate:
      return "Certificate";
    case AzureKeyVaultConnectionMethod.ManagedIdentity:
    case AzureAppConfigurationConnectionMethod.ManagedIdentity:
    case AzureClientSecretsConnectionMethod.ManagedIdentity:
    case AzureDevOpsConnectionMethod.ManagedIdentity:
    case AzureDnsConnectionMethod.ManagedIdentity:
    case AzureEntraIdConnectionMethod.ManagedIdentity:
      return "Managed Identity";
    case OVHConnectionMethod.Token:
      return "Token";
    case ADCSConnectionMethod.Kerberos:
      return "Kerberos";
    case KubernetesConnectionMethod.GatewayServiceAccount:
      return "Gateway Service Account";
    case KubernetesConnectionMethod.ServiceAccountToken:
      return "Service Account Token";
    default:
      // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
      throw new Error(`Unhandled App Connection Method: ${method}`);
  }
};

export const decryptAppConnection = async (
  appConnection: TAppConnections & {
    rotation?: {
      nextRotationAt?: Date | null;
      encryptedLastRotationMessage?: Buffer;
      rotationInterval: number;
      rotateAtUtc: { hours: number; minutes: number };
      rotationStatus: AppConnectionCredentialRotationStatus;
    };
    project?: { name: string; id: string; type: string; slug: string } | null;
  },
  kmsDataKeyService: TAppConnectionServiceFactoryDep["kmsDataKeyService"]
) => {
  const { encryptedCredentials, encryptedConfiguration, ...connectionWithoutEncrypted } = appConnection;

  return {
    ...connectionWithoutEncrypted,
    rotation: appConnection.rotation
      ? {
          ...appConnection.rotation,
          lastRotationMessage: appConnection.rotation.encryptedLastRotationMessage
            ? await decryptRotationMessage({
                orgId: appConnection.orgId,
                projectId: appConnection.projectId,
                encryptedLastRotationMessage: appConnection.rotation.encryptedLastRotationMessage,
                kmsDataKeyService
              })
            : null
        }
      : undefined,
    credentials: await decryptAppConnectionCredentials({
      encryptedCredentials,
      orgId: appConnection.orgId,
      projectId: appConnection.projectId,
      kmsDataKeyService
    }),
    configuration: await decryptAppConnectionConfiguration({
      encryptedConfiguration,
      orgId: appConnection.orgId,
      projectId: appConnection.projectId,
      kmsDataKeyService
    }),
    credentialsHash: crypto.nativeCrypto.createHash("sha256").update(encryptedCredentials).digest("hex")
  } as TAppConnection;
};

type TAzureManagedIdentityConnection = Extract<
  TAppConnection,
  {
    method:
      | AzureKeyVaultConnectionMethod.ManagedIdentity
      | AzureAppConfigurationConnectionMethod.ManagedIdentity
      | AzureClientSecretsConnectionMethod.ManagedIdentity
      | AzureDevOpsConnectionMethod.ManagedIdentity
      | AzureDnsConnectionMethod.ManagedIdentity
      | AzureEntraIdConnectionMethod.ManagedIdentity;
  }
>;

type TAzureManagedIdentityConnectionWithFederatedCredential = TAzureManagedIdentityConnection & {
  credentials: { federatedCredential: ReturnType<typeof getAzureConnectionFederatedCredential> };
};

type TGcpWorkloadIdentityFederationConnection = Extract<
  TAppConnection,
  { app: AppConnection.GCP; method: GcpConnectionMethod.WorkloadIdentityFederation }
>;

// Only for connections returned to the user, who copies these values into the cloud provider
export const addAppConnectionFederatedCredential = (
  appConnection: TAppConnection
):
  | Exclude<TAppConnection, TAzureManagedIdentityConnection | TGcpWorkloadIdentityFederationConnection>
  | TAzureManagedIdentityConnectionWithFederatedCredential
  | (TGcpWorkloadIdentityFederationConnection & {
      credentials: { federatedCredential: TGcpConnectionFederatedCredential };
    }) => {
  if (
    appConnection.app === AppConnection.GCP &&
    appConnection.method === GcpConnectionMethod.WorkloadIdentityFederation
  ) {
    return {
      ...appConnection,
      credentials: {
        ...appConnection.credentials,
        federatedCredential: getGcpConnectionFederatedCredential({
          id: appConnection.id,
          orgId: appConnection.orgId,
          workloadIdentityProvider: appConnection.credentials.workloadIdentityProvider
        })
      }
    };
  }

  switch (appConnection.method) {
    case AzureKeyVaultConnectionMethod.ManagedIdentity:
    case AzureAppConfigurationConnectionMethod.ManagedIdentity:
    case AzureClientSecretsConnectionMethod.ManagedIdentity:
    case AzureDevOpsConnectionMethod.ManagedIdentity:
    case AzureDnsConnectionMethod.ManagedIdentity:
    case AzureEntraIdConnectionMethod.ManagedIdentity:
      // TS cannot tie the spread credentials back to each connection's method, so the result is asserted
      return {
        ...appConnection,
        credentials: {
          ...appConnection.credentials,
          federatedCredential: getAzureConnectionFederatedCredential(appConnection)
        }
      } as TAzureManagedIdentityConnectionWithFederatedCredential;
    default:
      return appConnection as Exclude<
        TAppConnection,
        TAzureManagedIdentityConnection | TGcpWorkloadIdentityFederationConnection
      >;
  }
};

const platformManagedCredentialsNotSupported: TAppConnectionTransitionCredentialsToPlatform = ({ app }) => {
  throw new BadRequestError({
    message: `${APP_CONNECTION_NAME_MAP[app]} Connections do not support platform managed credentials.`
  });
};

export const TRANSITION_CONNECTION_CREDENTIALS_TO_PLATFORM: Record<
  AppConnection,
  TAppConnectionTransitionCredentialsToPlatform
> = {
  [AppConnection.AWS]: platformManagedCredentialsNotSupported,
  [AppConnection.Databricks]: platformManagedCredentialsNotSupported,
  [AppConnection.GitHub]: platformManagedCredentialsNotSupported,
  [AppConnection.GitHubRadar]: platformManagedCredentialsNotSupported,
  [AppConnection.GitHubIac]: platformManagedCredentialsNotSupported,
  [AppConnection.GCP]: platformManagedCredentialsNotSupported,
  [AppConnection.AzureKeyVault]: platformManagedCredentialsNotSupported,
  [AppConnection.AzureAppConfiguration]: platformManagedCredentialsNotSupported,
  [AppConnection.AzureDevOps]: platformManagedCredentialsNotSupported,
  [AppConnection.AzureADCS]: platformManagedCredentialsNotSupported,
  [AppConnection.ADCS]: platformManagedCredentialsNotSupported,
  [AppConnection.WinRM]: platformManagedCredentialsNotSupported,
  [AppConnection.Humanitec]: platformManagedCredentialsNotSupported,
  [AppConnection.Postgres]: transferSqlConnectionCredentialsToPlatform as TAppConnectionTransitionCredentialsToPlatform,
  [AppConnection.MsSql]: transferSqlConnectionCredentialsToPlatform as TAppConnectionTransitionCredentialsToPlatform,
  [AppConnection.MySql]: transferSqlConnectionCredentialsToPlatform as TAppConnectionTransitionCredentialsToPlatform,
  [AppConnection.TerraformCloud]: platformManagedCredentialsNotSupported,
  [AppConnection.Camunda]: platformManagedCredentialsNotSupported,
  [AppConnection.Vercel]: platformManagedCredentialsNotSupported,
  [AppConnection.AzureClientSecrets]: platformManagedCredentialsNotSupported,
  [AppConnection.Windmill]: platformManagedCredentialsNotSupported,
  [AppConnection.Auth0]: platformManagedCredentialsNotSupported,
  [AppConnection.HCVault]: platformManagedCredentialsNotSupported,
  [AppConnection.LDAP]: platformManagedCredentialsNotSupported, // we could support this in the future
  [AppConnection.TeamCity]: platformManagedCredentialsNotSupported,
  [AppConnection.OCI]: platformManagedCredentialsNotSupported,
  [AppConnection.OracleDB]: transferSqlConnectionCredentialsToPlatform as TAppConnectionTransitionCredentialsToPlatform,
  [AppConnection.OnePass]: platformManagedCredentialsNotSupported,
  [AppConnection.Heroku]: platformManagedCredentialsNotSupported,
  [AppConnection.HasuraCloud]: platformManagedCredentialsNotSupported,
  [AppConnection.Render]: platformManagedCredentialsNotSupported,
  [AppConnection.Flyio]: platformManagedCredentialsNotSupported,
  [AppConnection.TriggerDev]: platformManagedCredentialsNotSupported,
  [AppConnection.GitLab]: platformManagedCredentialsNotSupported,
  [AppConnection.Cloudflare]: platformManagedCredentialsNotSupported,
  [AppConnection.DNSMadeEasy]: platformManagedCredentialsNotSupported,
  [AppConnection.UltraDNS]: platformManagedCredentialsNotSupported,
  [AppConnection.AzureDNS]: platformManagedCredentialsNotSupported,
  [AppConnection.Zabbix]: platformManagedCredentialsNotSupported,
  [AppConnection.Railway]: platformManagedCredentialsNotSupported,
  [AppConnection.Bitbucket]: platformManagedCredentialsNotSupported,
  [AppConnection.Checkly]: platformManagedCredentialsNotSupported,
  [AppConnection.Supabase]: platformManagedCredentialsNotSupported,
  [AppConnection.DigitalOcean]: platformManagedCredentialsNotSupported,
  [AppConnection.Netlify]: platformManagedCredentialsNotSupported,
  [AppConnection.Northflank]: platformManagedCredentialsNotSupported,
  [AppConnection.Okta]: platformManagedCredentialsNotSupported,
  [AppConnection.Redis]: platformManagedCredentialsNotSupported,
  [AppConnection.MongoDB]: platformManagedCredentialsNotSupported,
  [AppConnection.LaravelForge]: platformManagedCredentialsNotSupported,
  [AppConnection.Chef]: platformManagedCredentialsNotSupported,
  [AppConnection.OctopusDeploy]: platformManagedCredentialsNotSupported,
  [AppConnection.SSH]: platformManagedCredentialsNotSupported,
  [AppConnection.Dbt]: platformManagedCredentialsNotSupported,
  [AppConnection.SMB]: platformManagedCredentialsNotSupported,
  [AppConnection.OpenRouter]: platformManagedCredentialsNotSupported,
  [AppConnection.OpenAI]: platformManagedCredentialsNotSupported,
  [AppConnection.Anthropic]: platformManagedCredentialsNotSupported,
  [AppConnection.Devin]: platformManagedCredentialsNotSupported,
  [AppConnection.CircleCI]: platformManagedCredentialsNotSupported,
  [AppConnection.Cloud66]: platformManagedCredentialsNotSupported,
  [AppConnection.AzureEntraId]: platformManagedCredentialsNotSupported,
  [AppConnection.MicrosoftIntune]: platformManagedCredentialsNotSupported,
  [AppConnection.Venafi]: platformManagedCredentialsNotSupported,
  [AppConnection.VenafiTpp]: platformManagedCredentialsNotSupported,
  [AppConnection.ExternalInfisical]: platformManagedCredentialsNotSupported,
  [AppConnection.NetScaler]: platformManagedCredentialsNotSupported,
  [AppConnection.PaloAltoNetworks]: platformManagedCredentialsNotSupported,
  [AppConnection.KempLoadMaster]: platformManagedCredentialsNotSupported,
  [AppConnection.Imperva]: platformManagedCredentialsNotSupported,
  [AppConnection.Doppler]: platformManagedCredentialsNotSupported,
  [AppConnection.OVH]: platformManagedCredentialsNotSupported,
  [AppConnection.Ona]: platformManagedCredentialsNotSupported,
  [AppConnection.DigiCert]: platformManagedCredentialsNotSupported,
  [AppConnection.TravisCI]: platformManagedCredentialsNotSupported,
  [AppConnection.Salesforce]: platformManagedCredentialsNotSupported,
  [AppConnection.Snowflake]: platformManagedCredentialsNotSupported,
  [AppConnection.Datadog]: platformManagedCredentialsNotSupported,
  [AppConnection.F5BigIp]: platformManagedCredentialsNotSupported,
  [AppConnection.GoDaddy]: platformManagedCredentialsNotSupported,
  [AppConnection.ZeroSSL]: platformManagedCredentialsNotSupported,
  [AppConnection.Convex]: platformManagedCredentialsNotSupported,
  [AppConnection.Rundeck]: platformManagedCredentialsNotSupported,
  [AppConnection.Portainer]: platformManagedCredentialsNotSupported,
  [AppConnection.Jenkins]: platformManagedCredentialsNotSupported,
  [AppConnection.Coolify]: platformManagedCredentialsNotSupported,
  [AppConnection.Buildkite]: platformManagedCredentialsNotSupported,
  [AppConnection.Qovery]: platformManagedCredentialsNotSupported,
  [AppConnection.LiteLLM]: platformManagedCredentialsNotSupported,
  [AppConnection.Fireworks]: platformManagedCredentialsNotSupported,
  [AppConnection.NutanixPrismCentral]: platformManagedCredentialsNotSupported,
  [AppConnection.PowerDns]: platformManagedCredentialsNotSupported,
  [AppConnection.Spacelift]: platformManagedCredentialsNotSupported,
  [AppConnection.Daytona]: platformManagedCredentialsNotSupported,
  [AppConnection.DenoDeploy]: platformManagedCredentialsNotSupported,
  [AppConnection.Stripe]: platformManagedCredentialsNotSupported,
  [AppConnection.Keeper]: platformManagedCredentialsNotSupported,
  [AppConnection.Redfish]: platformManagedCredentialsNotSupported,
  [AppConnection.ServiceNow]: platformManagedCredentialsNotSupported,
  [AppConnection.S3Compatible]: platformManagedCredentialsNotSupported,
  [AppConnection.AzureBlobStorage]: platformManagedCredentialsNotSupported,
  [AppConnection.Jira]: platformManagedCredentialsNotSupported,
  [AppConnection.ClickHouse]: platformManagedCredentialsNotSupported,
  [AppConnection.IncidentIo]: platformManagedCredentialsNotSupported,
  [AppConnection.SentinelOne]: platformManagedCredentialsNotSupported,
  [AppConnection.Linear]: platformManagedCredentialsNotSupported,
  [AppConnection.Rfc2136]: platformManagedCredentialsNotSupported,
  [AppConnection.Kubernetes]: platformManagedCredentialsNotSupported
};

/** Narrows the pool members a connection's create or update validation may run on. */
export const getAppConnectionGatewayPoolFilter = (
  app: AppConnection,
  method: TAppConnection["method"]
): { filter: TGatewayPoolMemberFilter; unavailableMessage: string } | undefined => {
  if (app === AppConnection.ADCS && method === ADCSConnectionMethod.Kerberos) return ADCS_KERBEROS_GATEWAY_POOL_FILTER;
  return undefined;
};

// Methods that authenticate as the connection's gateway and store no credentials of their own.
export const isGatewayAuthenticatedConnectionMethod = (app: string, method: string) =>
  app === AppConnection.Kubernetes && method === KubernetesConnectionMethod.GatewayServiceAccount;

// Methods whose stored credentials are handed to the gateway itself, such as the token a scan sends to it. Moving
// such a connection to another gateway would hand that gateway the stored credentials, so the move needs them again.
export const requiresCredentialsOnGatewayChange = (app: string, method: string) =>
  app === AppConnection.Kubernetes && method === KubernetesConnectionMethod.ServiceAccountToken;

type TGatewayRoute = { gatewayId?: string | null; gatewayPoolId?: string | null };

export const isGatewayRouteDifferent = (from: TGatewayRoute, to: TGatewayRoute) =>
  (from.gatewayId ?? null) !== (to.gatewayId ?? null) || (from.gatewayPoolId ?? null) !== (to.gatewayPoolId ?? null);

// A method that authenticates as its gateway can't work without one. Every Kubernetes connection needs one too:
// certificate discovery is the only feature that uses it, and its scans run on the gateway, so a Service Account Token
// connection without one could be saved but never used. Relax the Kubernetes part for that method once a feature can
// call the cluster from Infisical directly.
export const requiresGateway = (app: string, method: string) =>
  isGatewayAuthenticatedConnectionMethod(app, method) || app === AppConnection.Kubernetes;

export const enterpriseAppCheck = async (
  licenseService: TLicenseService,
  appConnection: AppConnection,
  orgId: string,
  errorMessage: string
) => {
  if (APP_CONNECTION_PLAN_MAP[appConnection] === AppConnectionPlanType.Enterprise) {
    const plan = await licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.EnterpriseAppConnections))
      throw new BadRequestError({
        message: errorMessage
      });
  }
};

type Resource = {
  name: string;
  id: string;
  projectId: string;
  projectName: string;
  projectSlug: string;
  projectType: string;
};

type UsageData = {
  secretSyncs: Resource[];
  secretRotations: Resource[];
  dataSources: Resource[];
  externalCas: Resource[];
};

type ResourceSummary = {
  name: string;
  id: string;
};

type ProjectWithResources = {
  id: string;
  name: string;
  slug: string;
  type: ProjectType;
  resources: {
    secretSyncs: ResourceSummary[];
    secretRotations: ResourceSummary[];
    dataSources: ResourceSummary[];
    externalCas: (ResourceSummary & { appConnectionId?: string; dnsAppConnectionId?: string })[];
  };
};

export const transformUsageToProjects = (data: UsageData): ProjectWithResources[] => {
  const projectMap = new Map<string, ProjectWithResources>();

  Object.entries(data).forEach(([resourceType, resources]) => {
    resources.forEach((resource) => {
      const { projectId, projectName, projectSlug, projectType, name, id, ...rest } = resource;

      const projectKey = projectId;

      if (!projectMap.has(projectKey)) {
        projectMap.set(projectKey, {
          id: projectId,
          name: projectName,
          slug: projectSlug,
          type: projectType as ProjectType,
          resources: {
            secretSyncs: [],
            secretRotations: [],
            dataSources: [],
            externalCas: []
          }
        });
      }

      const project = projectMap.get(projectKey)!;
      project.resources[resourceType as keyof ProjectWithResources["resources"]].push({
        name,
        id,
        ...rest
      });
    });
  });

  return Array.from(projectMap.values());
};
