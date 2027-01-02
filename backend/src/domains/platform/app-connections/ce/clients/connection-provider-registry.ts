import { ProjectType } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import {
  TGatewayConnectionService,
  TGatewayPoolMemberFilter,
  TGatewayReadService
} from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TUniversalAuthService } from "@app/domains/platform/machine-identities/ce/module";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { ChefClient, chefConnectionOption } from "../../ee/clients/chef/client";
import { OciClient, ociConnectionOption } from "../../ee/clients/oci/client";
import { oracleDBConnectionOption } from "../../ee/clients/oracledb/client";
import { TChefConnectionConfig } from "../../ee/models/providers/chef/chef-connection-types";
import { TOCIConnectionConfig } from "../../ee/models/providers/oci/oci-connection-types";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { TAppConnectionWithFederatedCredential } from "../models/app-connection-federated-credential";
import { APP_CONNECTION_NAME_MAP } from "../models/app-connection-maps";
import { TAppConnection, TAppConnectionConfig, TAppConnectionRaw } from "../models/app-connection-types";
import { ProductConnectionCatalog } from "../models/product-connection-catalog";
import { TOnePassConnectionConfig } from "../models/providers/1password/1password-connection-types";
import { ADCSConnectionMethod } from "../models/providers/adcs/adcs-connection-enums";
import { TADCSConnectionConfig } from "../models/providers/adcs/adcs-connection-types";
import { TAnthropicConnectionConfig } from "../models/providers/anthropic/anthropic-connection-types";
import { TAuth0ConnectionConfig } from "../models/providers/auth0/auth0-connection-types";
import { TAwsConnectionConfig } from "../models/providers/aws/aws-connection-types";
import { TAzureADCSConnectionConfig } from "../models/providers/azure-adcs/azure-adcs-connection-types";
import { AzureAppConfigurationConnectionMethod } from "../models/providers/azure-app-configuration/azure-app-configuration-connection-enums";
import { TAzureAppConfigurationConnectionConfig } from "../models/providers/azure-app-configuration/azure-app-configuration-connection-types";
import { TAzureBlobStorageConnectionConfig } from "../models/providers/azure-blob-storage/azure-blob-storage-connection-types";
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
import { TBitbucketConnectionConfig } from "../models/providers/bitbucket/bitbucket-connection-types";
import { TBuildkiteConnectionConfig } from "../models/providers/buildkite/buildkite-connection-types";
import { TCamundaConnectionConfig } from "../models/providers/camunda/camunda-connection-types";
import { TChecklyConnectionConfig } from "../models/providers/checkly/checkly-connection-types";
import { TCircleCIConnectionConfig } from "../models/providers/circleci/circleci-connection-types";
import { TClickHouseConnectionConfig } from "../models/providers/clickhouse/clickhouse-connection-types";
import { TCloud66ConnectionConfig } from "../models/providers/cloud-66/cloud-66-connection-types";
import { TCloudflareConnectionConfig } from "../models/providers/cloudflare/cloudflare-connection-types";
import { TConvexConnectionConfig } from "../models/providers/convex/convex-connection-types";
import { TCoolifyConnectionConfig } from "../models/providers/coolify/coolify-connection-types";
import { TDatabricksConnectionConfig } from "../models/providers/databricks/databricks-connection-types";
import { TDatadogConnectionConfig } from "../models/providers/datadog/datadog-connection-types";
import { TDaytonaConnectionConfig } from "../models/providers/daytona/daytona-connection-types";
import { TDbtConnectionConfig } from "../models/providers/dbt/dbt-connection-types";
import { TDenoDeployConnectionConfig } from "../models/providers/deno-deploy/deno-deploy-connection-types";
import { TDevinConnectionConfig } from "../models/providers/devin/devin-connection-types";
import { TDigiCertConnectionConfig } from "../models/providers/digicert/digicert-connection-types";
import { TDigitalOceanConnectionConfig } from "../models/providers/digital-ocean/digital-ocean-connection-types";
import { TDNSMadeEasyConnectionConfig } from "../models/providers/dns-made-easy/dns-made-easy-connection-types";
import { TDopplerConnectionConfig } from "../models/providers/doppler/doppler-connection-types";
import { TExternalInfisicalConnectionConfig } from "../models/providers/external-infisical/external-infisical-connection-types";
import { TF5BigIpConnectionConfig } from "../models/providers/f5-big-ip/f5-big-ip-connection-types";
import { TFireworksConnectionConfig } from "../models/providers/fireworks/fireworks-connection-types";
import { TFlyioConnectionConfig } from "../models/providers/flyio/flyio-connection-types";
import { GcpConnectionMethod } from "../models/providers/gcp/gcp-connection-enums";
import { TGcpConnectionConfig } from "../models/providers/gcp/gcp-connection-types";
import { TGitHubIacConnectionConfig } from "../models/providers/github-iac/github-iac-connection-types";
import { TGitHubRadarConnectionConfig } from "../models/providers/github-radar/github-radar-connection-types";
import { TGitHubConnectionConfig } from "../models/providers/github/github-connection-types";
import { TGitLabConnectionConfig } from "../models/providers/gitlab/gitlab-connection-types";
import { TGoDaddyConnectionConfig } from "../models/providers/godaddy/godaddy-connection-types";
import { THasuraCloudConnectionConfig } from "../models/providers/hasura-cloud/hasura-cloud-connection-types";
import { THCVaultConnectionConfig } from "../models/providers/hc-vault/hc-vault-connection-types";
import { THerokuConnectionConfig } from "../models/providers/heroku/heroku-connection-types";
import { THumanitecConnectionConfig } from "../models/providers/humanitec/humanitec-connection-types";
import { TImpervaConnectionConfig } from "../models/providers/imperva/imperva-connection-types";
import { TIncidentIoConnectionConfig } from "../models/providers/incident-io/incident-io-connection-types";
import { TJenkinsConnectionConfig } from "../models/providers/jenkins/jenkins-connection-types";
import { TJiraConnectionConfig } from "../models/providers/jira/jira-connection-types";
import { TKeeperConnectionConfig } from "../models/providers/keeper/keeper-connection-types";
import { TKempLoadMasterConnectionConfig } from "../models/providers/kemp-loadmaster/kemp-loadmaster-connection-types";
import { TKubernetesConnectionConfig } from "../models/providers/kubernetes/kubernetes-connection-types";
import { TLaravelForgeConnectionConfig } from "../models/providers/laravel-forge/laravel-forge-connection-types";
import { TLdapConnectionConfig } from "../models/providers/ldap/ldap-connection-types";
import { TLinearConnectionConfig } from "../models/providers/linear/linear-connection-types";
import { TLiteLLMConnectionConfig } from "../models/providers/litellm/litellm-connection-types";
import { TMicrosoftIntuneConnectionConfig } from "../models/providers/microsoft-intune/microsoft-intune-connection-types";
import { TMongoDBConnectionConfig } from "../models/providers/mongodb/mongodb-connection-types";
import { TNetlifyConnectionConfig } from "../models/providers/netlify/netlify-connection-types";
import { TNetScalerConnectionConfig } from "../models/providers/netscaler/netscaler-connection-types";
import { TNorthflankConnectionConfig } from "../models/providers/northflank/northflank-connection-types";
import { TNutanixPrismCentralConnectionConfig } from "../models/providers/nutanix-prism-central/nutanix-prism-central-connection-types";
import { TOctopusDeployConnectionConfig } from "../models/providers/octopus-deploy/octopus-deploy-connection-types";
import { TOktaConnectionConfig } from "../models/providers/okta/okta-connection-types";
import { TOnaConnectionConfig } from "../models/providers/ona/ona-connection-types";
import { TOpenRouterConnectionConfig } from "../models/providers/open-router/open-router-connection-types";
import { TOpenAIConnectionConfig } from "../models/providers/openai/openai-connection-types";
import { TOvhConnectionConfig } from "../models/providers/ovh/ovh-connection-types";
import { TPaloAltoNetworksConnectionConfig } from "../models/providers/palo-alto-networks/palo-alto-networks-connection-types";
import { TPortainerConnectionConfig } from "../models/providers/portainer/portainer-connection-types";
import { TPowerDnsConnectionConfig } from "../models/providers/powerdns/powerdns-connection-types";
import { TQoveryConnectionConfig } from "../models/providers/qovery/qovery-connection-types";
import { TRailwayConnectionConfig } from "../models/providers/railway/railway-connection-types";
import { TRedfishConnectionConfig } from "../models/providers/redfish/redfish-connection-types";
import { TRedisConnectionConfig } from "../models/providers/redis/redis-connection-types";
import { TRenderConnectionConfig } from "../models/providers/render/render-connection-types";
import { TRfc2136ConnectionConfig } from "../models/providers/rfc2136/rfc2136-connection-types";
import { TRundeckConnectionConfig } from "../models/providers/rundeck/rundeck-connection-types";
import { TS3CompatibleConnectionConfig } from "../models/providers/s3-compatible/s3-compatible-connection-types";
import { TSalesforceConnectionConfig } from "../models/providers/salesforce/salesforce-connection-types";
import { TSentinelOneConnectionConfig } from "../models/providers/sentinelone/sentinelone-connection-types";
import { TServiceNowConnectionConfig } from "../models/providers/servicenow/servicenow-connection-types";
import { TSqlConnectionConfig } from "../models/providers/shared-sql/sql-connection-types";
import { TSmbConnectionConfig } from "../models/providers/smb/smb-connection-types";
import { TSnowflakeConnectionConfig } from "../models/providers/snowflake/snowflake-connection-types";
import { TSpaceliftConnectionConfig } from "../models/providers/spacelift/spacelift-connection-types";
import { TSshConnectionConfig } from "../models/providers/ssh/ssh-connection-types";
import { TStripeConnectionConfig } from "../models/providers/stripe/stripe-connection-types";
import { TSupabaseConnectionConfig } from "../models/providers/supabase/supabase-connection-types";
import { TTeamCityConnectionConfig } from "../models/providers/teamcity/teamcity-connection-types";
import { TTerraformCloudConnectionConfig } from "../models/providers/terraform-cloud/terraform-cloud-connection-types";
import { TTravisCIConnectionConfig } from "../models/providers/travis-ci/travis-ci-connection-types";
import { TTriggerDevConnectionConfig } from "../models/providers/trigger-dev/trigger-dev-connection-types";
import { TUltraDNSConnectionConfig } from "../models/providers/ultradns/ultradns-connection-types";
import { TVenafiTppConnectionConfig } from "../models/providers/venafi-tpp/venafi-tpp-connection-types";
import { TVenafiConnectionConfig } from "../models/providers/venafi/venafi-connection-types";
import { TVercelConnectionConfig } from "../models/providers/vercel/vercel-connection-types";
import { TWindmillConnectionConfig } from "../models/providers/windmill/windmill-connection-types";
import { TWinRMConnectionConfig } from "../models/providers/winrm/winrm-connection-types";
import { TZabbixConnectionConfig } from "../models/providers/zabbix/zabbix-connection-types";
import { TZeroSslConnectionConfig } from "../models/providers/zerossl/zerossl-connection-types";
import {
  TAppConnectionsDependents,
  TAppConnectionsLegacyPorts,
  TConnectionProviderRegistry,
  TGatewayServices,
  TConvertedGitHubAppManifest,
  TGitHubAppCredentialsSource,
  TGitHubAppManifestConversion,
  TGitHubAppRegistrationInput,
  TResolvedGitHubAppCredentials
} from "../services/dependencies";
import { OnePassClient, onePassConnectionOption } from "./1password/client";
import { ADCS_KERBEROS_GATEWAY_POOL_FILTER, AdcsClient, adcsConnectionOption } from "./adcs/client";
import { AnthropicClient, anthropicConnectionOption } from "./anthropic/client";
import { Auth0Client, auth0ConnectionOption } from "./auth0/client";
import { AwsClient, awsConnectionOption } from "./aws/client";
import { AzureAdcsClient, azureAdcsConnectionOption } from "./azure-adcs/client";
import { AzureAppConfigurationClient, azureAppConfigurationConnectionOption } from "./azure-app-configuration/client";
import { AzureBlobStorageClient, azureBlobStorageConnectionOption } from "./azure-blob-storage/client";
import { AzureClientSecretsClient, azureClientSecretsConnectionOption } from "./azure-client-secrets/client";
import { AzureDevOpsClient, azureDevOpsConnectionOption } from "./azure-devops/client";
import { AzureDnsClient, azureDnsConnectionOption } from "./azure-dns/client";
import { AzureEntraIdClient, azureEntraIdConnectionOption } from "./azure-entra-id/client";
import { AzureKeyVaultClient, azureKeyVaultConnectionOption } from "./azure-key-vault/client";
import { BitbucketClient, bitbucketConnectionOption } from "./bitbucket/client";
import { BuildkiteClient, buildkiteConnectionOption } from "./buildkite/client";
import { CamundaClient, camundaConnectionOption } from "./camunda/client";
import { ChecklyClient, checklyConnectionOption } from "./checkly/client";
import { CircleCIClient, circleCIConnectionOption } from "./circleci/client";
import { ClickHouseClient, clickHouseConnectionOption } from "./clickhouse/client";
import { Cloud66Client, cloud66ConnectionOption } from "./cloud-66/client";
import { CloudflareClient, cloudflareConnectionOption } from "./cloudflare/client";
import { ConvexClient, convexConnectionOption } from "./convex/client";
import { CoolifyClient, coolifyConnectionOption } from "./coolify/client";
import { DatabricksClient, databricksConnectionOption } from "./databricks/client";
import { DatadogClient, datadogConnectionOption } from "./datadog/client";
import { DaytonaClient, daytonaConnectionOption } from "./daytona/client";
import { DbtClient, dbtConnectionOption } from "./dbt/client";
import { DenoDeployClient, denoDeployConnectionOption } from "./deno-deploy/client";
import { DevinClient, devinConnectionOption } from "./devin/client";
import { DigiCertClient, digiCertConnectionOption } from "./digicert/client";
import { DigitalOceanClient, digitalOceanConnectionOption } from "./digital-ocean/client";
import { DnsMadeEasyClient, dnsMadeEasyConnectionOption } from "./dns-made-easy/client";
import { DopplerClient, dopplerConnectionOption } from "./doppler/client";
import { ExternalInfisicalClient, externalInfisicalConnectionOption } from "./external-infisical/client";
import { F5BigIpClient, f5BigIpConnectionOption } from "./f5-big-ip/client";
import { FireworksClient, fireworksConnectionOption } from "./fireworks/client";
import { FlyioClient, flyioConnectionOption } from "./flyio/client";
import { GcpClient, gcpConnectionFederatedCredential, gcpConnectionOption } from "./gcp/client";
import { GitHubIacClient, gitHubIacConnectionOption } from "./github-iac/client";
import { GitHubRadarClient, gitHubRadarConnectionOption } from "./github-radar/client";
import {
  assertPlatformGitHubHostAllowed,
  buildGitHubAppRegistration,
  GitHubClient,
  gitHubConnectionOption
} from "./github/client";
import { GitLabClient, gitLabConnectionOption } from "./gitlab/client";
import { GoDaddyClient, goDaddyConnectionOption } from "./godaddy/client";
import { HasuraCloudClient, hasuraCloudConnectionOption } from "./hasura-cloud/client";
import { HcVaultClient, hcVaultConnectionOption } from "./hc-vault/client";
import { HerokuClient, herokuConnectionOption } from "./heroku/client";
import { HumanitecClient, humanitecConnectionOption } from "./humanitec/client";
import { ImpervaClient, impervaConnectionOption } from "./imperva/client";
import { IncidentIoClient, incidentIoConnectionOption } from "./incident-io/client";
import { JenkinsClient, jenkinsConnectionOption } from "./jenkins/client";
import { JiraClient, jiraConnectionOption } from "./jira/client";
import { KeeperClient, keeperConnectionOption } from "./keeper/client";
import { KempLoadMasterClient, kempLoadMasterConnectionOption } from "./kemp-loadmaster/client";
import { KubernetesClient, kubernetesConnectionOption } from "./kubernetes/client";
import { LaravelForgeClient, laravelForgeConnectionOption } from "./laravel-forge/client";
import { LdapClient, ldapConnectionOption } from "./ldap/client";
import { LinearClient, linearConnectionOption } from "./linear/client";
import { LiteLLMClient, liteLLMConnectionOption } from "./litellm/client";
import { MicrosoftIntuneClient, microsoftIntuneConnectionOption } from "./microsoft-intune/client";
import { MongoDBClient, mongoDBConnectionOption } from "./mongodb/client";
import { msSqlConnectionOption } from "./mssql/client";
import { mySqlConnectionOption } from "./mysql/client";
import { NetlifyClient, netlifyConnectionOption } from "./netlify/client";
import { NetScalerClient, netScalerConnectionOption } from "./netscaler/client";
import { NorthflankClient, northflankConnectionOption } from "./northflank/client";
import { NutanixPrismCentralClient, nutanixPrismCentralConnectionOption } from "./nutanix-prism-central/client";
import { OctopusDeployClient, octopusDeployConnectionOption } from "./octopus-deploy/client";
import { OktaClient, oktaConnectionOption } from "./okta/client";
import { OnaClient, onaConnectionOption } from "./ona/client";
import { OpenRouterClient, openRouterConnectionOption } from "./open-router/client";
import { OpenAIClient, openAIConnectionOption } from "./openai/client";
import { OvhClient, ovhConnectionOption } from "./ovh/client";
import { PaloAltoNetworksClient, paloAltoNetworksConnectionOption } from "./palo-alto-networks/client";
import { PortainerClient, portainerConnectionOption } from "./portainer/client";
import { postgresConnectionOption } from "./postgres/client";
import { PowerDnsClient, powerDnsConnectionOption } from "./powerdns/client";
import { QoveryClient, qoveryConnectionOption } from "./qovery/client";
import { RailwayClient, railwayConnectionOption } from "./railway/client";
import { RedfishClient, redfishConnectionOption } from "./redfish/client";
import { RedisClient, redisConnectionOption } from "./redis/client";
import { RenderClient, renderConnectionOption } from "./render/client";
import { Rfc2136Client, rfc2136ConnectionOption } from "./rfc2136/client";
import { RundeckClient, rundeckConnectionOption } from "./rundeck/client";
import { S3CompatibleClient, s3CompatibleConnectionOption } from "./s3-compatible/client";
import { SalesforceClient, salesforceConnectionOption } from "./salesforce/client";
import { SentinelOneClient, sentinelOneConnectionOption } from "./sentinelone/client";
import { ServiceNowClient, serviceNowConnectionOption } from "./servicenow/client";
import { azureConnectionFederatedCredential } from "./shared-azure/client";
import { SqlClient } from "./shared-sql/client";
import { SmbClient, smbConnectionOption } from "./smb/client";
import { SnowflakeClient, snowflakeConnectionOption } from "./snowflake/client";
import { SpaceliftClient, spaceliftConnectionOption } from "./spacelift/client";
import { SshClient, sshConnectionOption } from "./ssh/client";
import { StripeClient, stripeConnectionOption } from "./stripe/client";
import { SupabaseClient, supabaseConnectionOption } from "./supabase/client";
import { TeamCityClient, teamCityConnectionOption } from "./teamcity/client";
import { TerraformCloudClient, terraformCloudConnectionOption } from "./terraform-cloud/client";
import { TravisCIClient, travisCIConnectionOption } from "./travis-ci/client";
import { TriggerDevClient, triggerDevConnectionOption } from "./trigger-dev/client";
import { UltraDnsClient, ultraDnsConnectionOption } from "./ultradns/client";
import { VenafiTppClient, venafiTppConnectionOption } from "./venafi-tpp/client";
import { VenafiClient, venafiConnectionOption } from "./venafi/client";
import { VercelClient, vercelConnectionOption } from "./vercel/client";
import { WindmillClient, windmillConnectionOption } from "./windmill/client";
import { WinRMClient, winRMConnectionOption } from "./winrm/client";
import { ZabbixClient, zabbixConnectionOption } from "./zabbix/client";
import { ZeroSslClient, zeroSslConnectionOption } from "./zerossl/client";

type TAppConnectionCredentialsValidator = (
  appConnection: TAppConnectionConfig,
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >,
  gatewayReadService: Pick<TGatewayReadService, "getGatewayById">
) => Promise<TAppConnection["credentials"]>;

type TAppConnectionTransitionCredentialsToPlatform = (
  appConnection: TAppConnectionConfig,
  callback: (credentials: TAppConnection["credentials"]) => Promise<TAppConnectionRaw>,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">
) => Promise<TAppConnectionRaw>;

const validateSqlCredentials = ((
  config: TSqlConnectionConfig,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">
) => new SqlClient(config, { gatewayConnectionService }).validateCredentials()) as TAppConnectionCredentialsValidator;

const listAppConnectionOptions = async (
  instanceConfigService: TInstanceConfigService,
  productConnectionCatalog: ProductConnectionCatalog,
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
    awsConnectionOption({ INF_APP_CONNECTION_AWS_ACCESS_KEY_ID }),
    gitHubConnectionOption({ INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID, INF_APP_CONNECTION_GITHUB_APP_SLUG }),
    gitHubRadarConnectionOption({ INF_APP_CONNECTION_GITHUB_RADAR_APP_SLUG }),
    gitHubIacConnectionOption({ INF_APP_CONNECTION_GITHUB_IAC_APP_SLUG }),
    gcpConnectionOption(),
    azureKeyVaultConnectionOption({ INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID }),
    azureAppConfigurationConnectionOption({ INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID }),
    azureDevOpsConnectionOption({ INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID }),
    azureAdcsConnectionOption(),
    adcsConnectionOption(),
    winRMConnectionOption(),
    databricksConnectionOption(),
    humanitecConnectionOption(),
    terraformCloudConnectionOption(),
    vercelConnectionOption(),
    postgresConnectionOption(),
    msSqlConnectionOption(),
    mySqlConnectionOption(),
    camundaConnectionOption(),
    azureClientSecretsConnectionOption({ INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID }),
    windmillConnectionOption(),
    auth0ConnectionOption(),
    hcVaultConnectionOption(),
    ldapConnectionOption(),
    teamCityConnectionOption(),
    ociConnectionOption(),
    oracleDBConnectionOption(),
    onePassConnectionOption(),
    herokuConnectionOption({ INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_ID }),
    hasuraCloudConnectionOption(),
    renderConnectionOption(),
    laravelForgeConnectionOption(),
    octopusDeployConnectionOption(),
    flyioConnectionOption(),
    triggerDevConnectionOption(),
    gitLabConnectionOption({ INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID }),
    cloudflareConnectionOption(),
    dnsMadeEasyConnectionOption(),
    ultraDnsConnectionOption(),
    azureDnsConnectionOption(),
    zabbixConnectionOption(),
    railwayConnectionOption(),
    bitbucketConnectionOption(),
    checklyConnectionOption(),
    supabaseConnectionOption(),
    digitalOceanConnectionOption(),
    netlifyConnectionOption(),
    northflankConnectionOption(),
    oktaConnectionOption(),
    redisConnectionOption(),
    mongoDBConnectionOption(),
    chefConnectionOption(),
    sshConnectionOption(),
    dbtConnectionOption(),
    smbConnectionOption(),
    openRouterConnectionOption(),
    openAIConnectionOption(),
    anthropicConnectionOption(),
    devinConnectionOption(),
    circleCIConnectionOption(),
    cloud66ConnectionOption(),
    azureEntraIdConnectionOption(),
    microsoftIntuneConnectionOption(),
    venafiConnectionOption(),
    venafiTppConnectionOption(),
    externalInfisicalConnectionOption(),
    dopplerConnectionOption(),
    netScalerConnectionOption(),
    paloAltoNetworksConnectionOption(),
    kempLoadMasterConnectionOption(),
    impervaConnectionOption(),
    ovhConnectionOption(),
    onaConnectionOption(),
    digiCertConnectionOption(),
    goDaddyConnectionOption(),
    zeroSslConnectionOption(),
    travisCIConnectionOption(),
    salesforceConnectionOption(),
    snowflakeConnectionOption(),
    datadogConnectionOption(),
    f5BigIpConnectionOption(),
    convexConnectionOption(),
    rundeckConnectionOption(),
    portainerConnectionOption(),
    jenkinsConnectionOption(),
    coolifyConnectionOption(),
    buildkiteConnectionOption(),
    qoveryConnectionOption(),
    liteLLMConnectionOption(),
    fireworksConnectionOption(),
    nutanixPrismCentralConnectionOption(),
    powerDnsConnectionOption(),
    spaceliftConnectionOption(),
    daytonaConnectionOption(),
    denoDeployConnectionOption(),
    stripeConnectionOption({
      INF_APP_CONNECTION_STRIPE_OAUTH_CLIENT_ID,
      INF_APP_CONNECTION_STRIPE_OAUTH_AUTHORIZE_URL
    }),
    keeperConnectionOption(),
    redfishConnectionOption(),
    serviceNowConnectionOption(),
    s3CompatibleConnectionOption(),
    azureBlobStorageConnectionOption(),
    jiraConnectionOption(),
    clickHouseConnectionOption(),
    incidentIoConnectionOption(),
    sentinelOneConnectionOption(),
    linearConnectionOption(),
    rfc2136ConnectionOption(),
    kubernetesConnectionOption()
  ]
    .filter((option) => productConnectionCatalog.allows(option.app, projectType))
    .sort((a, b) => a.name.localeCompare(b.name));
};

const validateAppConnectionCredentials = async (
  appConnection: TAppConnectionConfig,
  gatewayConnectionService: TGatewayServices["gatewayConnectionService"],
  gatewayReadService: Pick<TGatewayServices["gatewayReadService"], "getGatewayById">,
  deps: {
    universalAuthService: Pick<TUniversalAuthService, "clientIdExists">;
    gitHubAppCredentials: TGitHubAppCredentialsSource;
    instanceConfigService: TInstanceConfigService;
    oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  }
): Promise<TAppConnection["credentials"]> => {
  const VALIDATE_APP_CONNECTION_CREDENTIALS_MAP: Record<AppConnectionProvider, TAppConnectionCredentialsValidator> = {
    [AppConnectionProvider.AWS]: ((config: TAppConnectionConfig) =>
      new AwsClient(
        config as TAwsConnectionConfig,
        deps.instanceConfigService
      ).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Databricks]: ((config: TDatabricksConnectionConfig) =>
      new DatabricksClient(config, {
        gatewayConnectionService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.GitHub]: ((config: TAppConnectionConfig, gw) =>
      GitHubClient.validateCredentials(config as TGitHubConnectionConfig, gw, {
        gitHubAppCredentials: deps.gitHubAppCredentials,
        instanceConfigService: deps.instanceConfigService
      })) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.GitHubRadar]: ((config: TAppConnectionConfig) =>
      GitHubRadarClient.validateCredentials(
        config as TGitHubRadarConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.GitHubIac]: ((config: TAppConnectionConfig) =>
      GitHubIacClient.validateCredentials(
        config as TGitHubIacConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.GCP]: ((config: TAppConnectionConfig) =>
      new GcpClient(config as TGcpConnectionConfig, {
        oidcIssuerService: deps.oidcIssuerService,
        instanceConfigService: deps.instanceConfigService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureKeyVault]: ((config: TAppConnectionConfig) =>
      new AzureKeyVaultClient(config as TAzureKeyVaultConnectionConfig, {
        oidcIssuerService: deps.oidcIssuerService,
        instanceConfigService: deps.instanceConfigService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureAppConfiguration]: ((config: TAppConnectionConfig) =>
      new AzureAppConfigurationClient(
        config as TAzureAppConfigurationConnectionConfig,
        deps.instanceConfigService,
        deps.oidcIssuerService
      ).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureClientSecrets]: ((config: TAppConnectionConfig) =>
      new AzureClientSecretsClient(config as TAzureClientSecretsConnectionConfig, {
        instanceConfigService: deps.instanceConfigService,
        oidcIssuerService: deps.oidcIssuerService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureDevOps]: ((config: TAppConnectionConfig) =>
      new AzureDevOpsClient(config as TAzureDevOpsConnectionConfig, {
        instanceConfigService: deps.instanceConfigService,
        oidcIssuerService: deps.oidcIssuerService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureADCS]: ((config: TAzureADCSConnectionConfig) =>
      AzureAdcsClient.validateCredentials(config.credentials)) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.ADCS]: ((config: TADCSConnectionConfig) =>
      new AdcsClient(config, {
        gatewayConnectionService,
        gatewayReadService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.WinRM]: ((config: TWinRMConnectionConfig) =>
      new WinRMClient(config, {
        gatewayConnectionService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Humanitec]: ((config: THumanitecConnectionConfig) =>
      new HumanitecClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Postgres]: validateSqlCredentials,
    [AppConnectionProvider.MsSql]: validateSqlCredentials,
    [AppConnectionProvider.MySql]: validateSqlCredentials,
    [AppConnectionProvider.Camunda]: ((config: TCamundaConnectionConfig) =>
      new CamundaClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Vercel]: ((config: TVercelConnectionConfig) =>
      new VercelClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.TerraformCloud]: ((config: TTerraformCloudConnectionConfig) =>
      new TerraformCloudClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Auth0]: ((config: TAuth0ConnectionConfig) =>
      new Auth0Client(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Windmill]: ((config: TWindmillConnectionConfig) =>
      new WindmillClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.HCVault]: ((config: THCVaultConnectionConfig) =>
      new HcVaultClient(config, {
        gatewayConnectionService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.LDAP]: ((config: TLdapConnectionConfig) =>
      new LdapClient(config, { gatewayConnectionService }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.TeamCity]: ((config: TTeamCityConnectionConfig) =>
      new TeamCityClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.OCI]: ((config: TOCIConnectionConfig) =>
      new OciClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.OracleDB]: validateSqlCredentials,
    [AppConnectionProvider.OnePass]: ((config: TOnePassConnectionConfig) =>
      new OnePassClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Heroku]: ((config: TAppConnectionConfig) =>
      new HerokuClient(config as THerokuConnectionConfig, {
        instanceConfigService: deps.instanceConfigService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.HasuraCloud]: ((config: THasuraCloudConnectionConfig) =>
      new HasuraCloudClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Render]: ((config: TRenderConnectionConfig) =>
      new RenderClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.LaravelForge]: ((config: TLaravelForgeConnectionConfig) =>
      new LaravelForgeClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Flyio]: ((config: TFlyioConnectionConfig) =>
      new FlyioClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.TriggerDev]: ((config: TTriggerDevConnectionConfig) =>
      new TriggerDevClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.GitLab]: ((config: TAppConnectionConfig) =>
      GitLabClient.validateCredentials(
        config as TGitLabConnectionConfig,
        deps.instanceConfigService
      )) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Cloudflare]: ((config: TCloudflareConnectionConfig) =>
      new CloudflareClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.DNSMadeEasy]: ((config: TDNSMadeEasyConnectionConfig) =>
      new DnsMadeEasyClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.UltraDNS]: ((config: TUltraDNSConnectionConfig) =>
      new UltraDnsClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureDNS]: ((config: TAppConnectionConfig) =>
      new AzureDnsClient(
        config as TAzureDnsConnectionConfig,
        deps.oidcIssuerService
      ).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Zabbix]: ((config: TZabbixConnectionConfig) =>
      new ZabbixClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Railway]: ((config: TRailwayConnectionConfig) =>
      new RailwayClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Bitbucket]: ((config: TBitbucketConnectionConfig) =>
      new BitbucketClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Checkly]: ((config: TChecklyConnectionConfig) =>
      new ChecklyClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Supabase]: ((config: TSupabaseConnectionConfig) =>
      new SupabaseClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.DigitalOcean]: ((config: TDigitalOceanConnectionConfig) =>
      new DigitalOceanClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Netlify]: ((config: TNetlifyConnectionConfig) =>
      new NetlifyClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Northflank]: ((config: TNorthflankConnectionConfig) =>
      new NorthflankClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Okta]: ((config: TOktaConnectionConfig) =>
      new OktaClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Chef]: ((config: TChefConnectionConfig) =>
      new ChefClient(config, gatewayConnectionService).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Redis]: ((config: TRedisConnectionConfig) =>
      new RedisClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.MongoDB]: ((config: TMongoDBConnectionConfig) =>
      new MongoDBClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.OctopusDeploy]: ((config: TOctopusDeployConnectionConfig) =>
      new OctopusDeployClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.SSH]: ((config: TSshConnectionConfig) =>
      new SshClient(config, { gatewayConnectionService }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Dbt]: ((config: TDbtConnectionConfig) =>
      new DbtClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.SMB]: ((config: TSmbConnectionConfig) =>
      new SmbClient(config, { gatewayConnectionService }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.OpenRouter]: ((config: TOpenRouterConnectionConfig) =>
      new OpenRouterClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.OpenAI]: ((config: TOpenAIConnectionConfig) =>
      new OpenAIClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Anthropic]: ((config: TAnthropicConnectionConfig) =>
      new AnthropicClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Devin]: ((config: TDevinConnectionConfig) =>
      new DevinClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.CircleCI]: ((config: TCircleCIConnectionConfig) =>
      new CircleCIClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Cloud66]: ((config: TCloud66ConnectionConfig) =>
      new Cloud66Client(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureEntraId]: ((config: TAppConnectionConfig) =>
      new AzureEntraIdClient(config as TAzureEntraIdConnectionConfig, {
        oidcIssuerService: deps.oidcIssuerService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.MicrosoftIntune]: ((config: TMicrosoftIntuneConnectionConfig) =>
      new MicrosoftIntuneClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Venafi]: ((config: TVenafiConnectionConfig) =>
      new VenafiClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.VenafiTpp]: ((config: TAppConnectionConfig) =>
      new VenafiTppClient(
        config as TVenafiTppConnectionConfig,
        gatewayConnectionService
      ).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.NetScaler]: ((config: TNetScalerConnectionConfig) =>
      new NetScalerClient(
        config,
        gatewayConnectionService
      ).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.PaloAltoNetworks]: ((config: TPaloAltoNetworksConnectionConfig) =>
      new PaloAltoNetworksClient(config, {
        gatewayConnectionService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.KempLoadMaster]: ((config: TKempLoadMasterConnectionConfig) =>
      new KempLoadMasterClient(
        config,
        gatewayConnectionService
      ).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Imperva]: ((config: TImpervaConnectionConfig) =>
      new ImpervaClient(config, gatewayConnectionService).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Ona]: ((config: TOnaConnectionConfig) =>
      new OnaClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.TravisCI]: ((config: TTravisCIConnectionConfig) =>
      new TravisCIClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.ExternalInfisical]: ((config: TAppConnectionConfig) =>
      new ExternalInfisicalClient(config as TExternalInfisicalConnectionConfig, {
        universalAuthService: deps.universalAuthService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Doppler]: ((config: TDopplerConnectionConfig) =>
      new DopplerClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Salesforce]: ((config: TSalesforceConnectionConfig) =>
      new SalesforceClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.OVH]: ((config: TOvhConnectionConfig) =>
      new OvhClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.DigiCert]: ((config: TDigiCertConnectionConfig) =>
      new DigiCertClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.GoDaddy]: ((config: TGoDaddyConnectionConfig) =>
      new GoDaddyClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.ZeroSSL]: ((config: TZeroSslConnectionConfig) =>
      new ZeroSslClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Snowflake]: ((config: TSnowflakeConnectionConfig) =>
      new SnowflakeClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Datadog]: ((config: TDatadogConnectionConfig) =>
      new DatadogClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.F5BigIp]: ((config: TF5BigIpConnectionConfig) =>
      new F5BigIpClient(config, gatewayConnectionService).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Convex]: ((config: TConvexConnectionConfig) =>
      new ConvexClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Rundeck]: ((config: TRundeckConnectionConfig) =>
      new RundeckClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Portainer]: ((config: TPortainerConnectionConfig) =>
      new PortainerClient(config, {
        gatewayConnectionService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Jenkins]: ((config: TJenkinsConnectionConfig) =>
      new JenkinsClient(config, {
        gatewayConnectionService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Coolify]: ((config: TCoolifyConnectionConfig) =>
      new CoolifyClient(config, {
        gatewayConnectionService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Buildkite]: ((config: TBuildkiteConnectionConfig) =>
      new BuildkiteClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Qovery]: ((config: TQoveryConnectionConfig) =>
      new QoveryClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.LiteLLM]: ((config: TLiteLLMConnectionConfig) =>
      new LiteLLMClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Fireworks]: ((config: TFireworksConnectionConfig) =>
      new FireworksClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.NutanixPrismCentral]: ((config: TNutanixPrismCentralConnectionConfig) =>
      new NutanixPrismCentralClient(
        config,
        gatewayConnectionService
      ).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.PowerDns]: ((config: TPowerDnsConnectionConfig) =>
      new PowerDnsClient(config, {
        gatewayConnectionService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Spacelift]: ((config: TSpaceliftConnectionConfig) =>
      new SpaceliftClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Daytona]: ((config: TDaytonaConnectionConfig) =>
      new DaytonaClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.DenoDeploy]: ((config: TDenoDeployConnectionConfig) =>
      new DenoDeployClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Stripe]: ((config: TAppConnectionConfig) =>
      new StripeClient(config as TStripeConnectionConfig, {
        instanceConfigService: deps.instanceConfigService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Keeper]: ((config: TKeeperConnectionConfig) =>
      new KeeperClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Redfish]: ((config: TRedfishConnectionConfig) =>
      new RedfishClient(config, gatewayConnectionService).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.ServiceNow]: ((config: TServiceNowConnectionConfig) =>
      new ServiceNowClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.S3Compatible]: ((config: TAppConnectionConfig) =>
      new S3CompatibleClient(
        config as TS3CompatibleConnectionConfig,
        deps.instanceConfigService
      ).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.AzureBlobStorage]: ((config: TAzureBlobStorageConnectionConfig) =>
      new AzureBlobStorageClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Jira]: ((config: TJiraConnectionConfig) =>
      new JiraClient(config, { gatewayConnectionService }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.ClickHouse]: ((config: TClickHouseConnectionConfig) =>
      new ClickHouseClient(config, {
        gatewayConnectionService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.IncidentIo]: ((config: TIncidentIoConnectionConfig) =>
      new IncidentIoClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.SentinelOne]: ((config: TSentinelOneConnectionConfig) =>
      new SentinelOneClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Linear]: ((config: TLinearConnectionConfig) =>
      new LinearClient(config).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Rfc2136]: ((config: TRfc2136ConnectionConfig) =>
      new Rfc2136Client(config, {
        gatewayConnectionService
      }).validateCredentials()) as TAppConnectionCredentialsValidator,
    [AppConnectionProvider.Kubernetes]: ((config: TKubernetesConnectionConfig) =>
      new KubernetesClient(config, {
        gatewayConnectionService
      }).validateCredentials()) as TAppConnectionCredentialsValidator
  };

  return VALIDATE_APP_CONNECTION_CREDENTIALS_MAP[appConnection.app](
    appConnection,
    gatewayConnectionService,
    gatewayReadService
  );
};

// Only for connections we return to the user, who pastes these values into the cloud provider.
const addAppConnectionFederatedCredential = (appConnection: TAppConnection): TAppConnectionWithFederatedCredential => {
  if (
    appConnection.app === AppConnectionProvider.GCP &&
    appConnection.method === GcpConnectionMethod.WorkloadIdentityFederation
  ) {
    return {
      ...appConnection,
      credentials: {
        ...appConnection.credentials,
        federatedCredential: gcpConnectionFederatedCredential({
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
      // TS can't tie the spread credentials back to the method, so we assert.
      return {
        ...appConnection,
        credentials: {
          ...appConnection.credentials,
          federatedCredential: azureConnectionFederatedCredential(appConnection)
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

const transferSqlCredentialsToPlatform = ((
  config: TSqlConnectionConfig,
  callback: (credentials: TSqlConnectionConfig["credentials"]) => Promise<TAppConnectionRaw>,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">
) =>
  new SqlClient(config, { gatewayConnectionService }).transferCredentialsToPlatform(
    callback
  )) as TAppConnectionTransitionCredentialsToPlatform;

// Only these can swap the creds for ones Infisical alone knows. Everything else refuses.
const TRANSITION_CONNECTION_CREDENTIALS_TO_PLATFORM: Partial<
  Record<AppConnectionProvider, TAppConnectionTransitionCredentialsToPlatform>
> = {
  [AppConnectionProvider.Postgres]: transferSqlCredentialsToPlatform,
  [AppConnectionProvider.MsSql]: transferSqlCredentialsToPlatform,
  [AppConnectionProvider.MySql]: transferSqlCredentialsToPlatform,
  [AppConnectionProvider.OracleDB]: transferSqlCredentialsToPlatform
};

const getAppConnectionGatewayPoolFilter = (
  app: AppConnectionProvider,
  method: TAppConnection["method"]
): { filter: TGatewayPoolMemberFilter; unavailableMessage: string } | undefined => {
  if (app === AppConnectionProvider.ADCS && method === ADCSConnectionMethod.Kerberos)
    return ADCS_KERBEROS_GATEWAY_POOL_FILTER;
  return undefined;
};

type TConnectionProviderRegistryDeps = {
  instanceConfigService: TInstanceConfigService;
  gitHubAppCredentials: TGitHubAppCredentialsSource;
  universalAuthService: Pick<TUniversalAuthService, "clientIdExists">;
  gateway: Pick<TGatewayServices, "gatewayConnectionService" | "gatewayReadService" | "gatewayRoutingService">;
  legacyPorts: { get(): TAppConnectionsLegacyPorts };
  dependents: { get(): TAppConnectionsDependents };
};

/** The only way core services reach provider code. */
export class ConnectionProviderRegistry implements TConnectionProviderRegistry {
  constructor(private readonly deps: TConnectionProviderRegistryDeps) {}

  listOptions(projectType?: ProjectType) {
    return listAppConnectionOptions(
      this.deps.instanceConfigService,
      this.deps.dependents.get().productConnectionCatalog,
      projectType
    );
  }

  validateCredentials(config: TAppConnectionConfig) {
    const ports = this.deps.legacyPorts.get();
    return validateAppConnectionCredentials(
      config,
      this.deps.gateway.gatewayConnectionService,
      this.deps.gateway.gatewayReadService,
      {
        universalAuthService: this.deps.universalAuthService,
        gitHubAppCredentials: this.deps.gitHubAppCredentials,
        instanceConfigService: this.deps.instanceConfigService,
        oidcIssuerService: ports.oidcIssuerService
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
    const transition =
      TRANSITION_CONNECTION_CREDENTIALS_TO_PLATFORM[config.app] ?? platformManagedCredentialsNotSupported;
    return transition(config, save, this.deps.gateway.gatewayConnectionService);
  }

  // eslint-disable-next-line class-methods-use-this
  withFederatedCredential(connection: TAppConnection) {
    return addAppConnectionFederatedCredential(connection);
  }

  // eslint-disable-next-line class-methods-use-this
  assertGitHubHostAllowed(host?: string | null) {
    assertPlatformGitHubHostAllowed(host);
  }

  // eslint-disable-next-line class-methods-use-this
  buildGitHubAppRegistration(input: TGitHubAppRegistrationInput) {
    return buildGitHubAppRegistration(input);
  }

  convertGitHubAppManifest(input: TGitHubAppManifestConversion): Promise<TConvertedGitHubAppManifest> {
    return GitHubClient.convertGitHubAppManifest(input, {
      gatewayConnectionService: this.deps.gateway.gatewayConnectionService,
      gatewayRoutingService: this.deps.gateway.gatewayRoutingService
    });
  }

  // eslint-disable-next-line class-methods-use-this
  uninstallGitHubAppInstallations(credentials: TResolvedGitHubAppCredentials, gitHubAppId: string) {
    return GitHubClient.uninstallGitHubAppInstallations(credentials, gitHubAppId);
  }
}
