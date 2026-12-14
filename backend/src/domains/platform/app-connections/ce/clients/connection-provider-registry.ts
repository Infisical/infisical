import { ProjectType } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { TGatewayPoolMemberFilter } from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { TGitHubAppDALFactory } from "@app/services/github-app/github-app-dal";
import { TIdentityUaDALFactory } from "@app/services/identity-ua/identity-ua-dal";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import {
  getChefConnectionListItem,
  validateChefConnectionCredentials
} from "../../ee/clients/chef/chef-connection-fns";
import { getOCIConnectionListItem, validateOCIConnectionCredentials } from "../../ee/clients/oci/oci-connection-fns";
import { getOracleDBConnectionListItem } from "../../ee/clients/oracledb/oracledb-connection-fns";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { TAppConnectionWithFederatedCredential } from "../models/app-connection-federated-credential";
import { APP_CONNECTION_NAME_MAP } from "../models/app-connection-maps";
import {
  TAppConnection,
  TAppConnectionConfig,
  TAppConnectionCredentialsValidator,
  TAppConnectionTransitionCredentialsToPlatform
} from "../models/app-connection-types";
import { ProductConnectionCatalog } from "../models/product-connection-catalog";
import { ADCSConnectionMethod } from "../models/providers/adcs/adcs-connection-enums";
import { TAwsConnectionConfig } from "../models/providers/aws/aws-connection-types";
import { AzureAppConfigurationConnectionMethod } from "../models/providers/azure-app-configuration/azure-app-configuration-connection-enums";
import { TAzureAppConfigurationConnectionConfig } from "../models/providers/azure-app-configuration/azure-app-configuration-connection-types";
import { AzureClientSecretsConnectionMethod } from "../models/providers/azure-client-secrets/azure-client-secrets-connection-enums";
import { TAzureClientSecretsConnectionConfig } from "../models/providers/azure-client-secrets/azure-client-secrets-connection-types";
import { AzureDevOpsConnectionMethod } from "../models/providers/azure-devops/azure-devops-enums";
import { TAzureDevOpsConnectionConfig } from "../models/providers/azure-devops/azure-devops-types";
import { AzureDnsConnectionMethod } from "../models/providers/azure-dns/azure-dns-connection-enums";
import { TAzureDnsConnectionConfig } from "../models/providers/azure-dns/azure-dns-connection-types";
import { AzureEntraIdConnectionMethod } from "../models/providers/azure-entra-id/azure-entra-id-connection-enums";
import { TAzureEntraIdConnectionConfig } from "../models/providers/azure-entra-id/azure-entra-id-connection-types";
import { AzureKeyVaultConnectionMethod } from "../models/providers/azure-key-vault/azure-key-vault-connection-enums";
import { TAzureKeyVaultConnectionConfig } from "../models/providers/azure-key-vault/azure-key-vault-connection-types";
import { TExternalInfisicalConnectionConfig } from "../models/providers/external-infisical/external-infisical-connection-types";
import { GcpConnectionMethod } from "../models/providers/gcp/gcp-connection-enums";
import { TGcpConnectionConfig } from "../models/providers/gcp/gcp-connection-types";
import { TGitHubRadarConnectionConfig } from "../models/providers/github-radar/github-radar-connection-types";
import { TGitHubConnectionConfig } from "../models/providers/github/github-connection-types";
import { TGitLabConnectionConfig } from "../models/providers/gitlab/gitlab-connection-types";
import { THerokuConnectionConfig } from "../models/providers/heroku/heroku-connection-types";
import { TS3CompatibleConnectionConfig } from "../models/providers/s3-compatible/s3-compatible-connection-types";
import { TStripeConnectionConfig } from "../models/providers/stripe/stripe-connection-types";
import { TVenafiTppConnectionConfig } from "../models/providers/venafi-tpp/venafi-tpp-connection-types";
import { TAppConnectionsLegacyPorts, TConnectionProviderRegistry, TGatewayServices } from "../services/dependencies";
import {
  getOnePassConnectionListItem,
  validateOnePassConnectionCredentials
} from "./1password/1password-connection-fns";
import {
  ADCS_KERBEROS_GATEWAY_POOL_FILTER,
  getADCSConnectionListItem,
  validateADCSConnectionCredentials
} from "./adcs/adcs-connection-fns";
import {
  getAnthropicConnectionListItem,
  validateAnthropicConnectionCredentials
} from "./anthropic/anthropic-connection-fns";
import { getAuth0ConnectionListItem, validateAuth0ConnectionCredentials } from "./auth0/auth0-connection-fns";
import { getAwsConnectionListItem, validateAwsConnectionCredentials } from "./aws/aws-connection-fns";
import {
  getAzureADCSConnectionListItem,
  validateAzureADCSConnectionCredentials
} from "./azure-adcs/azure-adcs-connection-fns";
import {
  getAzureAppConfigurationConnectionListItem,
  validateAzureAppConfigurationConnectionCredentials
} from "./azure-app-configuration/azure-app-configuration-connection-fns";
import {
  getAzureBlobStorageConnectionListItem,
  validateAzureBlobStorageConnectionCredentials
} from "./azure-blob-storage/azure-blob-storage-connection-fns";
import {
  getAzureClientSecretsConnectionListItem,
  validateAzureClientSecretsConnectionCredentials
} from "./azure-client-secrets/azure-client-secrets-connection-fns";
import {
  getAzureDevopsConnectionListItem,
  validateAzureDevOpsConnectionCredentials
} from "./azure-devops/azure-devops-fns";
import {
  getAzureDnsConnectionListItem,
  validateAzureDnsConnectionCredentials
} from "./azure-dns/azure-dns-connection-fns";
import {
  getAzureEntraIdConnectionListItem,
  validateAzureEntraIdConnectionCredentials
} from "./azure-entra-id/azure-entra-id-connection-fns";
import {
  getAzureKeyVaultConnectionListItem,
  validateAzureKeyVaultConnectionCredentials
} from "./azure-key-vault/azure-key-vault-connection-fns";
import {
  getBitbucketConnectionListItem,
  validateBitbucketConnectionCredentials
} from "./bitbucket/bitbucket-connection-fns";
import {
  getBuildkiteConnectionListItem,
  validateBuildkiteConnectionCredentials
} from "./buildkite/buildkite-connection-fns";
import { getCamundaConnectionListItem, validateCamundaConnectionCredentials } from "./camunda/camunda-connection-fns";
import { getChecklyConnectionListItem, validateChecklyConnectionCredentials } from "./checkly/checkly-connection-fns";
import {
  getCircleCIConnectionListItem,
  validateCircleCIConnectionCredentials
} from "./circleci/circleci-connection-fns";
import {
  getClickHouseConnectionListItem,
  validateClickHouseConnectionCredentials
} from "./clickhouse/clickhouse-connection-fns";
import { getCloud66ConnectionListItem, validateCloud66ConnectionCredentials } from "./cloud-66/cloud-66-connection-fns";
import {
  getCloudflareConnectionListItem,
  validateCloudflareConnectionCredentials
} from "./cloudflare/cloudflare-connection-fns";
import { getConvexConnectionListItem, validateConvexConnectionCredentials } from "./convex/convex-connection-fns";
import { getCoolifyConnectionListItem, validateCoolifyConnectionCredentials } from "./coolify/coolify-connection-fns";
import {
  getDatabricksConnectionListItem,
  validateDatabricksConnectionCredentials
} from "./databricks/databricks-connection-fns";
import { getDatadogConnectionListItem, validateDatadogConnectionCredentials } from "./datadog/datadog-connection-fns";
import { getDaytonaConnectionListItem, validateDaytonaConnectionCredentials } from "./daytona/daytona-connection-fns";
import { getDbtConnectionListItem, validateDbtConnectionCredentials } from "./dbt/dbt-connection-fns";
import { getDevinConnectionListItem, validateDevinConnectionCredentials } from "./devin/devin-connection-fns";
import {
  getDigiCertConnectionListItem,
  validateDigiCertConnectionCredentials
} from "./digicert/digicert-connection-fns";
import {
  getDigitalOceanConnectionListItem,
  validateDigitalOceanConnectionCredentials
} from "./digital-ocean/digital-ocean-connection-fns";
import {
  getDNSMadeEasyConnectionListItem,
  validateDNSMadeEasyConnectionCredentials
} from "./dns-made-easy/dns-made-easy-connection-fns";
import { getDopplerConnectionListItem, validateDopplerConnectionCredentials } from "./doppler/doppler-connection-fns";
import {
  getExternalInfisicalConnectionListItem,
  validateExternalInfisicalConnectionCredentials
} from "./external-infisical/external-infisical-connection-fns";
import {
  getF5BigIpConnectionListItem,
  validateF5BigIpConnectionCredentials
} from "./f5-big-ip/f5-big-ip-connection-fns";
import {
  getFireworksConnectionListItem,
  validateFireworksConnectionCredentials
} from "./fireworks/fireworks-connection-fns";
import { getFlyioConnectionListItem, validateFlyioConnectionCredentials } from "./flyio/flyio-connection-fns";
import {
  getGcpConnectionFederatedCredential,
  getGcpConnectionListItem,
  validateGcpConnectionCredentials
} from "./gcp/gcp-connection-fns";
import {
  getGitHubRadarConnectionListItem,
  validateGitHubRadarConnectionCredentials
} from "./github-radar/github-radar-connection-fns";
import { getGitHubConnectionListItem, validateGitHubConnectionCredentials } from "./github/github-connection-fns";
import { getGitLabConnectionListItem, validateGitLabConnectionCredentials } from "./gitlab/gitlab-connection-fns";
import { getGoDaddyConnectionListItem, validateGoDaddyConnectionCredentials } from "./godaddy/godaddy-connection-fns";
import {
  getHasuraCloudConnectionListItem,
  validateHasuraCloudConnectionCredentials
} from "./hasura-cloud/hasura-cloud-connection-fns";
import { getHCVaultConnectionListItem, validateHCVaultConnectionCredentials } from "./hc-vault/hc-vault-connection-fns";
import { getHerokuConnectionListItem, validateHerokuConnectionCredentials } from "./heroku/heroku-connection-fns";
import {
  getHumanitecConnectionListItem,
  validateHumanitecConnectionCredentials
} from "./humanitec/humanitec-connection-fns";
import { getImpervaConnectionListItem, validateImpervaConnectionCredentials } from "./imperva/imperva-connection-fns";
import {
  getIncidentIoConnectionListItem,
  validateIncidentIoConnectionCredentials
} from "./incident-io/incident-io-connection-fns";
import { getJenkinsConnectionListItem, validateJenkinsConnectionCredentials } from "./jenkins/jenkins-connection-fns";
import { getJiraConnectionListItem, validateJiraConnectionCredentials } from "./jira/jira-connection-fns";
import { getKeeperConnectionListItem, validateKeeperConnectionCredentials } from "./keeper/keeper-connection-fns";
import {
  getKempLoadMasterConnectionListItem,
  validateKempLoadMasterConnectionCredentials
} from "./kemp-loadmaster/kemp-loadmaster-connection-fns";
import {
  getKubernetesConnectionListItem,
  validateKubernetesConnectionCredentials
} from "./kubernetes/kubernetes-connection-fns";
import {
  getLaravelForgeConnectionListItem,
  validateLaravelForgeConnectionCredentials
} from "./laravel-forge/laravel-forge-connection-fns";
import { getLdapConnectionListItem, validateLdapConnectionCredentials } from "./ldap/ldap-connection-fns";
import { getLinearConnectionListItem, validateLinearConnectionCredentials } from "./linear/linear-connection-fns";
import { getLiteLLMConnectionListItem, validateLiteLLMConnectionCredentials } from "./litellm/litellm-connection-fns";
import {
  getMicrosoftIntuneConnectionListItem,
  validateMicrosoftIntuneConnectionCredentials
} from "./microsoft-intune/microsoft-intune-connection-fns";
import { getMongoDBConnectionListItem, validateMongoDBConnectionCredentials } from "./mongodb/mongodb-connection-fns";
import { getMsSqlConnectionListItem } from "./mssql/mssql-connection-fns";
import { getMySqlConnectionListItem } from "./mysql/mysql-connection-fns";
import { getNetlifyConnectionListItem, validateNetlifyConnectionCredentials } from "./netlify/netlify-connection-fns";
import {
  getNetScalerConnectionListItem,
  validateNetScalerConnectionCredentials
} from "./netscaler/netscaler-connection-fns";
import {
  getNorthflankConnectionListItem,
  validateNorthflankConnectionCredentials
} from "./northflank/northflank-connection-fns";
import {
  getNutanixPrismCentralConnectionListItem,
  validateNutanixPrismCentralConnectionCredentials
} from "./nutanix-prism-central/nutanix-prism-central-connection-fns";
import {
  getOctopusDeployConnectionListItem,
  validateOctopusDeployConnectionCredentials
} from "./octopus-deploy/octopus-deploy-connection-fns";
import { getOktaConnectionListItem, validateOktaConnectionCredentials } from "./okta/okta-connection-fns";
import { getOnaConnectionListItem, validateOnaConnectionCredentials } from "./ona/ona-connection-fns";
import {
  getOpenRouterConnectionListItem,
  validateOpenRouterConnectionCredentials
} from "./open-router/open-router-connection-fns";
import { getOpenAIConnectionListItem, validateOpenAIConnectionCredentials } from "./openai/openai-connection-fns";
import { getOvhConnectionListItem, validateOvhConnectionCredentials } from "./ovh/ovh-connection-fns";
import {
  getPaloAltoNetworksConnectionListItem,
  validatePaloAltoNetworksConnectionCredentials
} from "./palo-alto-networks/palo-alto-networks-connection-fns";
import {
  getPortainerConnectionListItem,
  validatePortainerConnectionCredentials
} from "./portainer/portainer-connection-fns";
import { getPostgresConnectionListItem } from "./postgres/postgres-connection-fns";
import {
  getPowerDnsConnectionListItem,
  validatePowerDnsConnectionCredentials
} from "./powerdns/powerdns-connection-fns";
import { getQoveryConnectionListItem, validateQoveryConnectionCredentials } from "./qovery/qovery-connection-fns";
import { getRailwayConnectionListItem, validateRailwayConnectionCredentials } from "./railway/railway-connection-fns";
import { getRedfishConnectionListItem, validateRedfishConnectionCredentials } from "./redfish/redfish-connection-fns";
import { getRedisConnectionListItem, validateRedisConnectionCredentials } from "./redis/redis-connection-fns";
import { getRenderConnectionListItem, validateRenderConnectionCredentials } from "./render/render-connection-fns";
import { getRfc2136ConnectionListItem, validateRfc2136ConnectionCredentials } from "./rfc2136/rfc2136-connection-fns";
import { getRundeckConnectionListItem, validateRundeckConnectionCredentials } from "./rundeck/rundeck-connection-fns";
import {
  getS3CompatibleConnectionListItem,
  validateS3CompatibleConnectionCredentials
} from "./s3-compatible/s3-compatible-connection-fns";
import {
  getSalesforceConnectionListItem,
  validateSalesforceConnectionCredentials
} from "./salesforce/salesforce-connection-fns";
import {
  getSentinelOneConnectionListItem,
  validateSentinelOneConnectionCredentials
} from "./sentinelone/sentinelone-connection-fns";
import {
  getServiceNowConnectionListItem,
  validateServiceNowConnectionCredentials
} from "./servicenow/servicenow-connection-fns";
import { getAzureConnectionFederatedCredential } from "./shared-azure/azure-managed-identity-fns";
import {
  transferSqlConnectionCredentialsToPlatform,
  validateSqlConnectionCredentials
} from "./shared-sql/sql-connection-fns";
import { getSmbConnectionListItem, validateSmbConnectionCredentials } from "./smb/smb-connection-fns";
import {
  getSnowflakeConnectionListItem,
  validateSnowflakeConnectionCredentials
} from "./snowflake/snowflake-connection-fns";
import {
  getSpaceliftConnectionListItem,
  validateSpaceliftConnectionCredentials
} from "./spacelift/spacelift-connection-fns";
import { getSshConnectionListItem, validateSshConnectionCredentials } from "./ssh/ssh-connection-fns";
import { getStripeConnectionListItem, validateStripeConnectionCredentials } from "./stripe/stripe-connection-fns";
import {
  getSupabaseConnectionListItem,
  validateSupabaseConnectionCredentials
} from "./supabase/supabase-connection-fns";
import {
  getTeamCityConnectionListItem,
  validateTeamCityConnectionCredentials
} from "./teamcity/teamcity-connection-fns";
import {
  getTerraformCloudConnectionListItem,
  validateTerraformCloudConnectionCredentials
} from "./terraform-cloud/terraform-cloud-connection-fns";
import {
  getTravisCIConnectionListItem,
  validateTravisCIConnectionCredentials
} from "./travis-ci/travis-ci-connection-fns";
import {
  getTriggerDevConnectionListItem,
  validateTriggerDevConnectionCredentials
} from "./trigger-dev/trigger-dev-connection-fns";
import {
  getUltraDNSConnectionListItem,
  validateUltraDNSConnectionCredentials
} from "./ultradns/ultradns-connection-fns";
import {
  getVenafiTppConnectionListItem,
  validateVenafiTppConnectionCredentials
} from "./venafi-tpp/venafi-tpp-connection-fns";
import { getVenafiConnectionListItem, validateVenafiConnectionCredentials } from "./venafi/venafi-connection-fns";
import { getVercelConnectionListItem, validateVercelConnectionCredentials } from "./vercel/vercel-connection-fns";
import {
  getWindmillConnectionListItem,
  validateWindmillConnectionCredentials
} from "./windmill/windmill-connection-fns";
import { getWinRMConnectionListItem, validateWinRMConnectionCredentials } from "./winrm/winrm-connection-fns";
import { getZabbixConnectionListItem, validateZabbixConnectionCredentials } from "./zabbix/zabbix-connection-fns";
import { getZeroSslConnectionListItem, validateZeroSslConnectionCredentials } from "./zerossl/zerossl-connection-fns";

export const listAppConnectionOptions = async (
  instanceConfigService: TInstanceConfigService,
  productConnectionCatalog: ProductConnectionCatalog,
  projectType?: ProjectType
) => {
  const {
    INF_APP_CONNECTION_AWS_ACCESS_KEY_ID,
    INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID,
    INF_APP_CONNECTION_GITHUB_APP_SLUG,
    INF_APP_CONNECTION_GITHUB_RADAR_APP_SLUG,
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
    .filter((option) => productConnectionCatalog.allows(option.app, projectType))
    .sort((a, b) => a.name.localeCompare(b.name));
};

export const validateAppConnectionCredentials = async (
  appConnection: TAppConnectionConfig,
  gatewayConnectionService: TGatewayServices["gatewayConnectionService"],
  gatewayReadService: Pick<TGatewayServices["gatewayReadService"], "getGatewayById">,
  deps: {
    identityUaDAL: Pick<TIdentityUaDALFactory, "findOne">;
    gitHubAppDAL: Pick<TGitHubAppDALFactory, "findOne">;
    kmsDataKeyService: TKmsDataKeyService;
    instanceConfigService: TInstanceConfigService;
    keyStore: Pick<TKeyStoreFactory, "setItemWithExpiryNX">;
    oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
    actorId?: string;
  }
): Promise<TAppConnection["credentials"]> => {
  const VALIDATE_APP_CONNECTION_CREDENTIALS_MAP: Record<AppConnectionProvider, TAppConnectionCredentialsValidator> = {
    [AppConnectionProvider.AWS]: ((config: TAppConnectionConfig) =>
      validateAwsConnectionCredentials(
        config as TAwsConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Databricks]: validateDatabricksConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.GitHub]: ((config: TAppConnectionConfig, gw) =>
      validateGitHubConnectionCredentials(config as TGitHubConnectionConfig, gw, {
        gitHubAppDAL: deps.gitHubAppDAL,
        kmsDataKeyService: deps.kmsDataKeyService,
        instanceConfigService: deps.instanceConfigService
      })) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.GitHubRadar]: ((config: TAppConnectionConfig) =>
      validateGitHubRadarConnectionCredentials(
        config as TGitHubRadarConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.GCP]: ((config: TAppConnectionConfig) =>
      validateGcpConnectionCredentials(
        config as TGcpConnectionConfig,
        deps.oidcIssuerService,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureKeyVault]: ((config: TAppConnectionConfig) =>
      validateAzureKeyVaultConnectionCredentials(
        config as TAzureKeyVaultConnectionConfig,
        deps.oidcIssuerService,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureAppConfiguration]: ((config: TAppConnectionConfig) =>
      validateAzureAppConfigurationConnectionCredentials(
        config as TAzureAppConfigurationConnectionConfig,
        deps.instanceConfigService,
        deps.oidcIssuerService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureClientSecrets]: ((config: TAppConnectionConfig) =>
      validateAzureClientSecretsConnectionCredentials(
        config as TAzureClientSecretsConnectionConfig,
        deps.instanceConfigService,
        deps.oidcIssuerService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureDevOps]: ((config: TAppConnectionConfig) =>
      validateAzureDevOpsConnectionCredentials(
        config as TAzureDevOpsConnectionConfig,
        deps.instanceConfigService,
        deps.oidcIssuerService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureADCS]: validateAzureADCSConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.ADCS]: validateADCSConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.WinRM]: validateWinRMConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Humanitec]: validateHumanitecConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Postgres]: validateSqlConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.MsSql]: validateSqlConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.MySql]: validateSqlConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Camunda]: validateCamundaConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Vercel]: validateVercelConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.TerraformCloud]:
      validateTerraformCloudConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Auth0]: validateAuth0ConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Windmill]: validateWindmillConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.HCVault]:
      validateHCVaultConnectionCredentials as unknown as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.LDAP]: validateLdapConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.TeamCity]: validateTeamCityConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.OCI]: validateOCIConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.OracleDB]: validateSqlConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.OnePass]: validateOnePassConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Heroku]: ((config: TAppConnectionConfig) =>
      validateHerokuConnectionCredentials(
        config as THerokuConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.HasuraCloud]: validateHasuraCloudConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Render]: validateRenderConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.LaravelForge]:
      validateLaravelForgeConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Flyio]: validateFlyioConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.TriggerDev]: validateTriggerDevConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.GitLab]: ((config: TAppConnectionConfig) =>
      validateGitLabConnectionCredentials(
        config as TGitLabConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Cloudflare]: validateCloudflareConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.DNSMadeEasy]: validateDNSMadeEasyConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.UltraDNS]: validateUltraDNSConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureDNS]: ((config: TAppConnectionConfig) =>
      validateAzureDnsConnectionCredentials(
        config as TAzureDnsConnectionConfig,
        deps.oidcIssuerService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Zabbix]: validateZabbixConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Railway]: validateRailwayConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Bitbucket]: validateBitbucketConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Checkly]: validateChecklyConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Supabase]: validateSupabaseConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.DigitalOcean]:
      validateDigitalOceanConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Netlify]: validateNetlifyConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Northflank]: validateNorthflankConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Okta]: validateOktaConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Chef]: validateChefConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Redis]: validateRedisConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.MongoDB]: validateMongoDBConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.OctopusDeploy]:
      validateOctopusDeployConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.SSH]: validateSshConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Dbt]: validateDbtConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.SMB]: validateSmbConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.OpenRouter]: validateOpenRouterConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.OpenAI]: validateOpenAIConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Anthropic]: validateAnthropicConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Devin]: validateDevinConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.CircleCI]: validateCircleCIConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Cloud66]: validateCloud66ConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureEntraId]: ((config: TAppConnectionConfig) =>
      validateAzureEntraIdConnectionCredentials(
        config as TAzureEntraIdConnectionConfig,
        deps.oidcIssuerService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.MicrosoftIntune]:
      validateMicrosoftIntuneConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Venafi]: validateVenafiConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.VenafiTpp]: ((config: TAppConnectionConfig) =>
      validateVenafiTppConnectionCredentials(
        config as TVenafiTppConnectionConfig,
        gatewayConnectionService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.NetScaler]: validateNetScalerConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.PaloAltoNetworks]:
      validatePaloAltoNetworksConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.KempLoadMaster]:
      validateKempLoadMasterConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Imperva]: validateImpervaConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Ona]: validateOnaConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.TravisCI]: validateTravisCIConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.ExternalInfisical]: ((config: TAppConnectionConfig) =>
      validateExternalInfisicalConnectionCredentials(
        config as TExternalInfisicalConnectionConfig,
        deps.identityUaDAL
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Doppler]: validateDopplerConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Salesforce]: validateSalesforceConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.OVH]: validateOvhConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.DigiCert]: validateDigiCertConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.GoDaddy]: validateGoDaddyConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.ZeroSSL]: validateZeroSslConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Snowflake]: validateSnowflakeConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Datadog]: validateDatadogConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.F5BigIp]: validateF5BigIpConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Convex]: validateConvexConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Rundeck]: validateRundeckConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Portainer]: validatePortainerConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Jenkins]: validateJenkinsConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Coolify]: validateCoolifyConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Buildkite]: validateBuildkiteConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Qovery]: validateQoveryConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.LiteLLM]: validateLiteLLMConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Fireworks]: validateFireworksConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.NutanixPrismCentral]:
      validateNutanixPrismCentralConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.PowerDns]: validatePowerDnsConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Spacelift]: validateSpaceliftConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Daytona]: validateDaytonaConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Stripe]: ((config: TAppConnectionConfig) =>
      validateStripeConnectionCredentials(
        config as TStripeConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Keeper]: validateKeeperConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Redfish]: validateRedfishConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.ServiceNow]: validateServiceNowConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.S3Compatible]: ((config: TAppConnectionConfig) =>
      validateS3CompatibleConnectionCredentials(
        config as TS3CompatibleConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureBlobStorage]:
      validateAzureBlobStorageConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Jira]: validateJiraConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.ClickHouse]: validateClickHouseConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.IncidentIo]: validateIncidentIoConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.SentinelOne]: validateSentinelOneConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Linear]: validateLinearConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Rfc2136]: validateRfc2136ConnectionCredentials as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Kubernetes]: validateKubernetesConnectionCredentials as TAppConnectionCredentialsValidator
  };

  return VALIDATE_APP_CONNECTION_CREDENTIALS_MAP[appConnection.app](
    appConnection,
    gatewayConnectionService,
    gatewayReadService
  );
};

// Only for connections returned to the user, who copies these values into the cloud provider
export const addAppConnectionFederatedCredential = (
  appConnection: TAppConnection
): TAppConnectionWithFederatedCredential => {
  if (
    appConnection.app === AppConnectionProvider.GCP &&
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
      } as TAppConnectionWithFederatedCredential;
    default:
      return appConnection as TAppConnectionWithFederatedCredential;
  }
};

const platformManagedCredentialsNotSupported: TAppConnectionTransitionCredentialsToPlatform = ({ app }) => {
  throw new RuleViolationError({
    message: `${APP_CONNECTION_NAME_MAP[app]} Connections do not support platform managed credentials.`
  });
};

export const TRANSITION_CONNECTION_CREDENTIALS_TO_PLATFORM: Record<
  AppConnectionProvider,
  TAppConnectionTransitionCredentialsToPlatform
> = {
  [AppConnectionProvider.AWS]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Databricks]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.GitHub]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.GitHubRadar]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.GCP]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.AzureKeyVault]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.AzureAppConfiguration]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.AzureDevOps]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.AzureADCS]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.ADCS]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.WinRM]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Humanitec]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Postgres]:
    transferSqlConnectionCredentialsToPlatform as TAppConnectionTransitionCredentialsToPlatform,
  [AppConnectionProvider.MsSql]:
    transferSqlConnectionCredentialsToPlatform as TAppConnectionTransitionCredentialsToPlatform,
  [AppConnectionProvider.MySql]:
    transferSqlConnectionCredentialsToPlatform as TAppConnectionTransitionCredentialsToPlatform,
  [AppConnectionProvider.TerraformCloud]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Camunda]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Vercel]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.AzureClientSecrets]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Windmill]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Auth0]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.HCVault]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.LDAP]: platformManagedCredentialsNotSupported, // we could support this in the future
  [AppConnectionProvider.TeamCity]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.OCI]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.OracleDB]:
    transferSqlConnectionCredentialsToPlatform as TAppConnectionTransitionCredentialsToPlatform,
  [AppConnectionProvider.OnePass]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Heroku]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.HasuraCloud]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Render]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Flyio]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.TriggerDev]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.GitLab]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Cloudflare]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.DNSMadeEasy]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.UltraDNS]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.AzureDNS]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Zabbix]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Railway]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Bitbucket]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Checkly]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Supabase]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.DigitalOcean]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Netlify]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Northflank]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Okta]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Redis]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.MongoDB]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.LaravelForge]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Chef]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.OctopusDeploy]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.SSH]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Dbt]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.SMB]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.OpenRouter]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.OpenAI]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Anthropic]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Devin]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.CircleCI]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Cloud66]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.AzureEntraId]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.MicrosoftIntune]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Venafi]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.VenafiTpp]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.ExternalInfisical]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.NetScaler]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.PaloAltoNetworks]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.KempLoadMaster]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Imperva]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Doppler]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.OVH]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Ona]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.DigiCert]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.TravisCI]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Salesforce]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Snowflake]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Datadog]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.F5BigIp]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.GoDaddy]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.ZeroSSL]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Convex]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Rundeck]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Portainer]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Jenkins]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Coolify]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Buildkite]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Qovery]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.LiteLLM]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Fireworks]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.NutanixPrismCentral]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.PowerDns]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Spacelift]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Daytona]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Stripe]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Keeper]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Redfish]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.ServiceNow]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.S3Compatible]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.AzureBlobStorage]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Jira]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.ClickHouse]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.IncidentIo]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.SentinelOne]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Linear]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Rfc2136]: platformManagedCredentialsNotSupported,
  [AppConnectionProvider.Kubernetes]: platformManagedCredentialsNotSupported
};

/** Narrows the pool members a connection's create or update validation may run on. */
export const getAppConnectionGatewayPoolFilter = (
  app: AppConnectionProvider,
  method: TAppConnection["method"]
): { filter: TGatewayPoolMemberFilter; unavailableMessage: string } | undefined => {
  if (app === AppConnectionProvider.ADCS && method === ADCSConnectionMethod.Kerberos)
    return ADCS_KERBEROS_GATEWAY_POOL_FILTER;
  return undefined;
};

type TConnectionProviderRegistryDeps = {
  instanceConfigService: TInstanceConfigService;
  kmsDataKeyService: TKmsDataKeyService;
  keyStore: Pick<TKeyStoreFactory, "setItemWithExpiryNX">;
  gateway: Pick<TGatewayServices, "gatewayConnectionService" | "gatewayReadService">;
  legacyPorts: { get(): TAppConnectionsLegacyPorts };
};

/** The one place the core services reach provider code through. Each method picks the provider by the connection's app. */
export class ConnectionProviderRegistry implements TConnectionProviderRegistry {
  constructor(private readonly deps: TConnectionProviderRegistryDeps) {}

  listOptions(projectType?: ProjectType) {
    return listAppConnectionOptions(
      this.deps.instanceConfigService,
      this.deps.legacyPorts.get().productConnectionCatalog,
      projectType
    );
  }

  validateCredentials(config: TAppConnectionConfig, actorId: string) {
    const ports = this.deps.legacyPorts.get();
    return validateAppConnectionCredentials(
      config,
      this.deps.gateway.gatewayConnectionService,
      this.deps.gateway.gatewayReadService,
      {
        identityUaDAL: ports.identityUaDAL,
        gitHubAppDAL: ports.gitHubAppDAL,
        kmsDataKeyService: this.deps.kmsDataKeyService,
        instanceConfigService: this.deps.instanceConfigService,
        keyStore: this.deps.keyStore,
        oidcIssuerService: ports.oidcIssuerService,
        actorId
      }
    );
  }

  // eslint-disable-next-line class-methods-use-this
  gatewayPoolFilter(provider: AppConnectionProvider, method: TAppConnection["method"]) {
    return getAppConnectionGatewayPoolFilter(provider, method);
  }

  transitionCredentialsToPlatform(
    config: TAppConnectionConfig,
    save: Parameters<TAppConnectionTransitionCredentialsToPlatform>[1]
  ) {
    return TRANSITION_CONNECTION_CREDENTIALS_TO_PLATFORM[config.app](
      config,
      save,
      this.deps.gateway.gatewayConnectionService
    );
  }

  // eslint-disable-next-line class-methods-use-this
  withFederatedCredential(connection: TAppConnection) {
    return addAppConnectionFederatedCredential(connection);
  }
}
