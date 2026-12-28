import { registerChefConnectionRouter } from "../../ee/router/chef-connection-router";
import { registerOCIConnectionRouter } from "../../ee/router/oci-connection-router";
import { registerOracleDBConnectionRouter } from "../../ee/router/oracledb-connection-router";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerOnePassConnectionRouter } from "./1password-connection-router";
import { registerADCSConnectionRouter } from "./adcs-connection-router";
import { registerAnthropicConnectionRouter } from "./anthropic-connection-router";
import { registerAuth0ConnectionRouter } from "./auth0-connection-router";
import { registerAwsConnectionRouter } from "./aws-connection-router";
import { registerAzureADCSConnectionRouter } from "./azure-adcs-connection-router";
import { registerAzureAppConfigurationConnectionRouter } from "./azure-app-configuration-connection-router";
import { registerAzureBlobStorageConnectionRouter } from "./azure-blob-storage-connection-router";
import { registerAzureClientSecretsConnectionRouter } from "./azure-client-secrets-connection-router";
import { registerAzureDevOpsConnectionRouter } from "./azure-devops-connection-router";
import { registerAzureDnsConnectionRouter } from "./azure-dns-connection-router";
import { registerAzureEntraIdConnectionRouter } from "./azure-entra-id-connection-router";
import { registerAzureKeyVaultConnectionRouter } from "./azure-key-vault-connection-router";
import { registerBitbucketConnectionRouter } from "./bitbucket-connection-router";
import { registerBuildkiteConnectionRouter } from "./buildkite-connection-router";
import { registerCamundaConnectionRouter } from "./camunda-connection-router";
import { registerChecklyConnectionRouter } from "./checkly-connection-router";
import { registerCircleCIConnectionRouter } from "./circleci-connection-router";
import { registerClickHouseConnectionRouter } from "./clickhouse-connection-router";
import { registerCloud66ConnectionRouter } from "./cloud-66-connection-router";
import { registerCloudflareConnectionRouter } from "./cloudflare-connection-router";
import { registerConvexConnectionRouter } from "./convex-connection-router";
import { registerCoolifyConnectionRouter } from "./coolify-connection-router";
import { registerDatabricksConnectionRouter } from "./databricks-connection-router";
import { registerDatadogConnectionRouter } from "./datadog-connection-router";
import { registerDaytonaConnectionRouter } from "./daytona-connection-router";
import { registerDbtConnectionRouter } from "./dbt-connection-router";
import { registerDenoDeployConnectionRouter } from "./deno-deploy-connection-router";
import { registerDevinConnectionRouter } from "./devin-connection-router";
import { registerDigiCertConnectionRouter } from "./digicert-connection-router";
import { registerDigitalOceanConnectionRouter } from "./digital-ocean-connection-router";
import { registerDNSMadeEasyConnectionRouter } from "./dns-made-easy-connection-router";
import { registerDopplerConnectionRouter } from "./doppler-connection-router";
import { registerExternalInfisicalConnectionRouter } from "./external-infisical-connection-router";
import { registerF5BigIpConnectionRouter } from "./f5-big-ip-connection-router";
import { registerFireworksConnectionRouter } from "./fireworks-connection-router";
import { registerFlyioConnectionRouter } from "./flyio-connection-router";
import { registerGcpConnectionRouter } from "./gcp-connection-router";
import { registerGitHubConnectionRouter } from "./github-connection-router";
import { registerGitHubIacConnectionRouter } from "./github-iac-connection-router";
import { registerGitHubRadarConnectionRouter } from "./github-radar-connection-router";
import { registerGitLabConnectionRouter } from "./gitlab-connection-router";
import { registerGoDaddyConnectionRouter } from "./godaddy-connection-router";
import { registerHasuraCloudConnectionRouter } from "./hasura-cloud-connection-router";
import { registerHCVaultConnectionRouter } from "./hc-vault-connection-router";
import { registerHerokuConnectionRouter } from "./heroku-connection-router";
import { registerHumanitecConnectionRouter } from "./humanitec-connection-router";
import { registerImpervaConnectionRouter } from "./imperva-connection-router";
import { registerIncidentIoConnectionRouter } from "./incident-io-connection-router";
import { registerJenkinsConnectionRouter } from "./jenkins-connection-router";
import { registerJiraConnectionRouter } from "./jira-connection-router";
import { registerKeeperConnectionRouter } from "./keeper-connection-router";
import { registerKempLoadMasterConnectionRouter } from "./kemp-loadmaster-connection-router";
import { registerKubernetesConnectionRouter } from "./kubernetes-connection-router";
import { registerLaravelForgeConnectionRouter } from "./laravel-forge-connection-router";
import { registerLdapConnectionRouter } from "./ldap-connection-router";
import { registerLinearConnectionRouter } from "./linear-connection-router";
import { registerLiteLLMConnectionRouter } from "./litellm-connection-router";
import { registerMicrosoftIntuneConnectionRouter } from "./microsoft-intune-connection-router";
import { registerMongoDBConnectionRouter } from "./mongodb-connection-router";
import { registerMsSqlConnectionRouter } from "./mssql-connection-router";
import { registerMySqlConnectionRouter } from "./mysql-connection-router";
import { registerNetlifyConnectionRouter } from "./netlify-connection-router";
import { registerNetScalerConnectionRouter } from "./netscaler-connection-router";
import { registerNorthflankConnectionRouter } from "./northflank-connection-router";
import { registerNutanixPrismCentralConnectionRouter } from "./nutanix-prism-central-connection-router";
import { registerOctopusDeployConnectionRouter } from "./octopus-deploy-connection-router";
import { registerOktaConnectionRouter } from "./okta-connection-router";
import { registerOnaConnectionRouter } from "./ona-connection-router";
import { registerOpenRouterConnectionRouter } from "./open-router-connection-router";
import { registerOpenAIConnectionRouter } from "./openai-connection-router";
import { registerOvhConnectionRouter } from "./ovh-connection-router";
import { registerPaloAltoNetworksConnectionRouter } from "./palo-alto-networks-connection-router";
import { registerPortainerConnectionRouter } from "./portainer-connection-router";
import { registerPostgresConnectionRouter } from "./postgres-connection-router";
import { registerPowerDnsConnectionRouter } from "./powerdns-connection-router";
import { registerQoveryConnectionRouter } from "./qovery-connection-router";
import { registerRailwayConnectionRouter } from "./railway-connection-router";
import { registerRedfishConnectionRouter } from "./redfish-connection-router";
import { registerRedisConnectionRouter } from "./redis-connection-router";
import { registerRenderConnectionRouter } from "./render-connection-router";
import { registerRfc2136ConnectionRouter } from "./rfc2136-connection-router";
import { registerRundeckConnectionRouter } from "./rundeck-connection-router";
import { registerS3CompatibleConnectionRouter } from "./s3-compatible-connection-router";
import { registerSalesforceConnectionRouter } from "./salesforce-connection-router";
import { registerSentinelOneConnectionRouter } from "./sentinelone-connection-router";
import { registerServiceNowConnectionRouter } from "./servicenow-connection-router";
import { registerSmbConnectionRouter } from "./smb-connection-router";
import { registerSnowflakeConnectionRouter } from "./snowflake-connection-router";
import { registerSpaceliftConnectionRouter } from "./spacelift-connection-router";
import { registerSshConnectionRouter } from "./ssh-connection-router";
import { registerStripeConnectionRouter } from "./stripe-connection-router";
import { registerSupabaseConnectionRouter } from "./supabase-connection-router";
import { registerTeamCityConnectionRouter } from "./teamcity-connection-router";
import { registerTerraformCloudConnectionRouter } from "./terraform-cloud-router";
import { registerTravisCIConnectionRouter } from "./travis-ci-connection-router";
import { registerTriggerDevConnectionRouter } from "./trigger-dev-connection-router";
import { TAppConnectionRouterServices } from "./types";
import { registerUltraDNSConnectionRouter } from "./ultradns-connection-router";
import { registerVenafiConnectionRouter } from "./venafi-connection-router";
import { registerVenafiTppConnectionRouter } from "./venafi-tpp-connection-router";
import { registerVercelConnectionRouter } from "./vercel-connection-router";
import { registerWindmillConnectionRouter } from "./windmill-connection-router";
import { registerWinRMConnectionRouter } from "./winrm-connection-router";
import { registerZabbixConnectionRouter } from "./zabbix-connection-router";
import { registerZeroSslConnectionRouter } from "./zerossl-connection-router";

export * from "./app-connection-router";

export const APP_CONNECTION_REGISTER_ROUTER_MAP: Record<
  AppConnectionProvider,
  (server: FastifyZodProvider, services: TAppConnectionRouterServices) => Promise<void>
> = {
  [AppConnectionProvider.AWS]: registerAwsConnectionRouter,
  [AppConnectionProvider.GitHub]: registerGitHubConnectionRouter,
  [AppConnectionProvider.GitHubRadar]: registerGitHubRadarConnectionRouter,
  [AppConnectionProvider.GitHubIac]: registerGitHubIacConnectionRouter,
  [AppConnectionProvider.GCP]: registerGcpConnectionRouter,
  [AppConnectionProvider.AzureKeyVault]: registerAzureKeyVaultConnectionRouter,
  [AppConnectionProvider.AzureAppConfiguration]: registerAzureAppConfigurationConnectionRouter,
  [AppConnectionProvider.AzureClientSecrets]: registerAzureClientSecretsConnectionRouter,
  [AppConnectionProvider.AzureDevOps]: registerAzureDevOpsConnectionRouter,
  [AppConnectionProvider.AzureADCS]: registerAzureADCSConnectionRouter,
  [AppConnectionProvider.ADCS]: registerADCSConnectionRouter,
  [AppConnectionProvider.AzureDNS]: registerAzureDnsConnectionRouter,
  [AppConnectionProvider.Databricks]: registerDatabricksConnectionRouter,
  [AppConnectionProvider.Humanitec]: registerHumanitecConnectionRouter,
  [AppConnectionProvider.TerraformCloud]: registerTerraformCloudConnectionRouter,
  [AppConnectionProvider.Vercel]: registerVercelConnectionRouter,
  [AppConnectionProvider.Postgres]: registerPostgresConnectionRouter,
  [AppConnectionProvider.PowerDns]: registerPowerDnsConnectionRouter,
  [AppConnectionProvider.MsSql]: registerMsSqlConnectionRouter,
  [AppConnectionProvider.MySql]: registerMySqlConnectionRouter,
  [AppConnectionProvider.Camunda]: registerCamundaConnectionRouter,
  [AppConnectionProvider.Windmill]: registerWindmillConnectionRouter,
  [AppConnectionProvider.Auth0]: registerAuth0ConnectionRouter,
  [AppConnectionProvider.HCVault]: registerHCVaultConnectionRouter,
  [AppConnectionProvider.LDAP]: registerLdapConnectionRouter,
  [AppConnectionProvider.TeamCity]: registerTeamCityConnectionRouter,
  [AppConnectionProvider.OCI]: registerOCIConnectionRouter,
  [AppConnectionProvider.OracleDB]: registerOracleDBConnectionRouter,
  [AppConnectionProvider.OnePass]: registerOnePassConnectionRouter,
  [AppConnectionProvider.Heroku]: registerHerokuConnectionRouter,
  [AppConnectionProvider.Render]: registerRenderConnectionRouter,
  [AppConnectionProvider.LaravelForge]: registerLaravelForgeConnectionRouter,
  [AppConnectionProvider.Flyio]: registerFlyioConnectionRouter,
  [AppConnectionProvider.TriggerDev]: registerTriggerDevConnectionRouter,
  [AppConnectionProvider.GitLab]: registerGitLabConnectionRouter,
  [AppConnectionProvider.Cloudflare]: registerCloudflareConnectionRouter,
  [AppConnectionProvider.DNSMadeEasy]: registerDNSMadeEasyConnectionRouter,
  [AppConnectionProvider.UltraDNS]: registerUltraDNSConnectionRouter,
  [AppConnectionProvider.Bitbucket]: registerBitbucketConnectionRouter,
  [AppConnectionProvider.Zabbix]: registerZabbixConnectionRouter,
  [AppConnectionProvider.Railway]: registerRailwayConnectionRouter,
  [AppConnectionProvider.Checkly]: registerChecklyConnectionRouter,
  [AppConnectionProvider.Supabase]: registerSupabaseConnectionRouter,
  [AppConnectionProvider.DigitalOcean]: registerDigitalOceanConnectionRouter,
  [AppConnectionProvider.Netlify]: registerNetlifyConnectionRouter,
  [AppConnectionProvider.Northflank]: registerNorthflankConnectionRouter,
  [AppConnectionProvider.Okta]: registerOktaConnectionRouter,
  [AppConnectionProvider.Redis]: registerRedisConnectionRouter,
  [AppConnectionProvider.MongoDB]: registerMongoDBConnectionRouter,
  [AppConnectionProvider.Chef]: registerChefConnectionRouter,
  [AppConnectionProvider.OctopusDeploy]: registerOctopusDeployConnectionRouter,
  [AppConnectionProvider.SSH]: registerSshConnectionRouter,
  [AppConnectionProvider.Dbt]: registerDbtConnectionRouter,
  [AppConnectionProvider.SMB]: registerSmbConnectionRouter,
  [AppConnectionProvider.WinRM]: registerWinRMConnectionRouter,
  [AppConnectionProvider.OpenRouter]: registerOpenRouterConnectionRouter,
  [AppConnectionProvider.OpenAI]: registerOpenAIConnectionRouter,
  [AppConnectionProvider.CircleCI]: registerCircleCIConnectionRouter,
  [AppConnectionProvider.Cloud66]: registerCloud66ConnectionRouter,
  [AppConnectionProvider.AzureEntraId]: registerAzureEntraIdConnectionRouter,
  [AppConnectionProvider.MicrosoftIntune]: registerMicrosoftIntuneConnectionRouter,
  [AppConnectionProvider.Venafi]: registerVenafiConnectionRouter,
  [AppConnectionProvider.VenafiTpp]: registerVenafiTppConnectionRouter,
  [AppConnectionProvider.ExternalInfisical]: registerExternalInfisicalConnectionRouter,
  [AppConnectionProvider.Doppler]: registerDopplerConnectionRouter,
  [AppConnectionProvider.NetScaler]: registerNetScalerConnectionRouter,
  [AppConnectionProvider.PaloAltoNetworks]: registerPaloAltoNetworksConnectionRouter,
  [AppConnectionProvider.KempLoadMaster]: registerKempLoadMasterConnectionRouter,
  [AppConnectionProvider.Imperva]: registerImpervaConnectionRouter,
  [AppConnectionProvider.Anthropic]: registerAnthropicConnectionRouter,
  [AppConnectionProvider.OVH]: registerOvhConnectionRouter,
  [AppConnectionProvider.Devin]: registerDevinConnectionRouter,
  [AppConnectionProvider.Ona]: registerOnaConnectionRouter,
  [AppConnectionProvider.DigiCert]: registerDigiCertConnectionRouter,
  [AppConnectionProvider.GoDaddy]: registerGoDaddyConnectionRouter,
  [AppConnectionProvider.ZeroSSL]: registerZeroSslConnectionRouter,
  [AppConnectionProvider.TravisCI]: registerTravisCIConnectionRouter,
  [AppConnectionProvider.Salesforce]: registerSalesforceConnectionRouter,
  [AppConnectionProvider.Snowflake]: registerSnowflakeConnectionRouter,
  [AppConnectionProvider.Datadog]: registerDatadogConnectionRouter,
  [AppConnectionProvider.F5BigIp]: registerF5BigIpConnectionRouter,
  [AppConnectionProvider.Convex]: registerConvexConnectionRouter,
  [AppConnectionProvider.Rundeck]: registerRundeckConnectionRouter,
  [AppConnectionProvider.Portainer]: registerPortainerConnectionRouter,
  [AppConnectionProvider.Jenkins]: registerJenkinsConnectionRouter,
  [AppConnectionProvider.Coolify]: registerCoolifyConnectionRouter,
  [AppConnectionProvider.Buildkite]: registerBuildkiteConnectionRouter,
  [AppConnectionProvider.HasuraCloud]: registerHasuraCloudConnectionRouter,
  [AppConnectionProvider.Qovery]: registerQoveryConnectionRouter,
  [AppConnectionProvider.LiteLLM]: registerLiteLLMConnectionRouter,
  [AppConnectionProvider.Fireworks]: registerFireworksConnectionRouter,
  [AppConnectionProvider.NutanixPrismCentral]: registerNutanixPrismCentralConnectionRouter,
  [AppConnectionProvider.Spacelift]: registerSpaceliftConnectionRouter,
  [AppConnectionProvider.Daytona]: registerDaytonaConnectionRouter,
  [AppConnectionProvider.DenoDeploy]: registerDenoDeployConnectionRouter,
  [AppConnectionProvider.Stripe]: registerStripeConnectionRouter,
  [AppConnectionProvider.Keeper]: registerKeeperConnectionRouter,
  [AppConnectionProvider.Redfish]: registerRedfishConnectionRouter,
  [AppConnectionProvider.ServiceNow]: registerServiceNowConnectionRouter,
  [AppConnectionProvider.S3Compatible]: registerS3CompatibleConnectionRouter,
  [AppConnectionProvider.AzureBlobStorage]: registerAzureBlobStorageConnectionRouter,
  [AppConnectionProvider.Jira]: registerJiraConnectionRouter,
  [AppConnectionProvider.ClickHouse]: registerClickHouseConnectionRouter,
  [AppConnectionProvider.IncidentIo]: registerIncidentIoConnectionRouter,
  [AppConnectionProvider.SentinelOne]: registerSentinelOneConnectionRouter,
  [AppConnectionProvider.Linear]: registerLinearConnectionRouter,
  [AppConnectionProvider.Rfc2136]: registerRfc2136ConnectionRouter,
  [AppConnectionProvider.Kubernetes]: registerKubernetesConnectionRouter
};
