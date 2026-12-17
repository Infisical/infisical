import { AppConnection } from "../enums";
import { TOnePassConnection } from "./1password-connection";
import { TAdcsConnection } from "./adcs-connection";
import { TAnthropicConnection } from "./anthropic-connection";
import { TAppConnectionOption } from "./app-options";
import { TAuth0Connection } from "./auth0-connection";
import { TAwsConnection } from "./aws-connection";
import { TAzureADCSConnection } from "./azure-adcs-connection";
import { TAzureAppConfigurationConnection } from "./azure-app-configuration-connection";
import { TAzureBlobStorageConnection } from "./azure-blob-storage-connection";
import { TAzureClientSecretsConnection } from "./azure-client-secrets-connection";
import { TAzureDevOpsConnection } from "./azure-devops-connection";
import { TAzureDNSConnection } from "./azure-dns-connection";
import { TAzureEntraIdConnection } from "./azure-entra-id-connection";
import { TAzureKeyVaultConnection } from "./azure-key-vault-connection";
import { TBitbucketConnection } from "./bitbucket-connection";
import { TBuildkiteConnection } from "./buildkite-connection";
import { TCamundaConnection } from "./camunda-connection";
import { TChecklyConnection } from "./checkly-connection";
import { TChefConnection } from "./chef-connection";
import { TCircleCIConnection } from "./circleci-connection";
import { TClickHouseConnection } from "./clickhouse-connection";
import { TCloud66Connection } from "./cloud-66-connection";
import { TCloudflareConnection } from "./cloudflare-connection";
import { TConvexConnection } from "./convex-connection";
import { TCoolifyConnection } from "./coolify-connection";
import { TDatabricksConnection } from "./databricks-connection";
import { TDatadogConnection } from "./datadog-connection";
import { TDaytonaConnection } from "./daytona-connection";
import { TDbtConnection } from "./dbt-connection";
import { TDenoDeployConnection } from "./deno-deploy-connection";
import { TDevinConnection } from "./devin-connection";
import { TDigiCertConnection } from "./digicert-connection";
import { TDigitalOceanConnection } from "./digital-ocean";
import { TDNSMadeEasyConnection } from "./dns-made-easy-connection";
import { TDopplerConnection } from "./doppler-connection";
import { TExternalInfisicalConnection } from "./external-infisical-connection";
import { TF5BigIpConnection } from "./f5-big-ip-connection";
import { TFireworksConnection } from "./fireworks-connection";
import { TFlyioConnection } from "./flyio-connection";
import { TGcpConnection } from "./gcp-connection";
import { TGitHubConnection } from "./github-connection";
import { TGitHubIacConnection } from "./github-iac-connection";
import { TGitHubRadarConnection } from "./github-radar-connection";
import { TGitLabConnection } from "./gitlab-connection";
import { TGoDaddyConnection } from "./godaddy-connection";
import { THasuraCloudConnection } from "./hasura-cloud-connection";
import { THCVaultConnection } from "./hc-vault-connection";
import { THerokuConnection } from "./heroku-connection";
import { THumanitecConnection } from "./humanitec-connection";
import { TImpervaConnection } from "./imperva-connection";
import { TIncidentIoConnection } from "./incident-io-connection";
import { TJenkinsConnection } from "./jenkins-connection";
import { TJiraConnection } from "./jira-connection";
import { TKeeperConnection } from "./keeper-connection";
import { TKempLoadMasterConnection } from "./kemp-loadmaster-connection";
import { TKubernetesConnection } from "./kubernetes-connection";
import { TLaravelForgeConnection } from "./laravel-forge-connection";
import { TLdapConnection } from "./ldap-connection";
import { TLinearConnection } from "./linear-connection";
import { TLiteLLMConnection } from "./litellm-connection";
import { TMicrosoftIntuneConnection } from "./microsoft-intune-connection";
import { TMongoDBConnection } from "./mongodb-connection";
import { TMsSqlConnection } from "./mssql-connection";
import { TMySqlConnection } from "./mysql-connection";
import { TNetlifyConnection } from "./netlify-connection";
import { TNetScalerConnection } from "./netscaler-connection";
import { TNorthflankConnection } from "./northflank-connection";
import { TNutanixPrismCentralConnection } from "./nutanix-prism-central-connection";
import { TOCIConnection } from "./oci-connection";
import { TOctopusDeployConnection } from "./octopus-deploy-connection";
import { TOktaConnection } from "./okta-connection";
import { TOnaConnection } from "./ona-connection";
import { TOpenAIConnection } from "./open-ai-connection";
import { TOpenRouterConnection } from "./open-router-connection";
import { TOracleDBConnection } from "./oracledb-connection";
import { TOvhConnection } from "./ovh-connection";
import { TPaloAltoNetworksConnection } from "./palo-alto-networks-connection";
import { TPortainerConnection } from "./portainer-connection";
import { TPostgresConnection } from "./postgres-connection";
import { TPowerDnsConnection } from "./powerdns-connection";
import { TQoveryConnection } from "./qovery-connection";
import { TRailwayConnection } from "./railway-connection";
import { TRedfishConnection } from "./redfish-connection";
import { TRedisConnection } from "./redis-connection";
import { TRenderConnection } from "./render-connection";
import { TRfc2136Connection } from "./rfc2136-connection";
import { TRundeckConnection } from "./rundeck-connection";
import { TS3CompatibleConnection } from "./s3-compatible-connection";
import { TSalesforceConnection } from "./salesforce-connection";
import { TSentinelOneConnection } from "./sentinelone-connection";
import { TServiceNowConnection } from "./servicenow-connection";
import { TSmbConnection } from "./smb-connection";
import { TSnowflakeConnection } from "./snowflake-connection";
import { TSpaceliftConnection } from "./spacelift-connection";
import { TSshConnection } from "./ssh-connection";
import { TStripeConnection } from "./stripe-connection";
import { TSupabaseConnection } from "./supabase-connection";
import { TTeamCityConnection } from "./teamcity-connection";
import { TTerraformCloudConnection } from "./terraform-cloud-connection";
import { TTravisCIConnection } from "./travis-ci-connection";
import { TTriggerDevConnection } from "./trigger-dev-connection";
import { TUltraDNSConnection } from "./ultradns-connection";
import { TVenafiConnection } from "./venafi-connection";
import { TVenafiTppConnection } from "./venafi-tpp-connection";
import { TVercelConnection } from "./vercel-connection";
import { TWindmillConnection } from "./windmill-connection";
import { TWinRMConnection } from "./winrm-connection";
import { TZabbixConnection } from "./zabbix-connection";
import { TZeroSslConnection } from "./zerossl-connection";

export * from "./1password-connection";
export * from "./sentinelone-connection";
export * from "./adcs-connection";
export * from "./auth0-connection";
export * from "./aws-connection";
export * from "./azure-adcs-connection";
export * from "./azure-app-configuration-connection";
export * from "./azure-client-secrets-connection";
export * from "./azure-devops-connection";
export * from "./azure-dns-connection";
export * from "./azure-entra-id-connection";
export * from "./azure-federated-credential";
export * from "./azure-key-vault-connection";
export * from "./bitbucket-connection";
export * from "./camunda-connection";
export * from "./checkly-connection";
export * from "./clickhouse-connection";
export * from "./chef-connection";
export * from "./circleci-connection";
export * from "./cloud-66-connection";
export * from "./cloudflare-connection";
export * from "./convex-connection";
export * from "./databricks-connection";
export * from "./datadog-connection";
export * from "./daytona-connection";
export * from "./dbt-connection";
export * from "./deno-deploy-connection";
export * from "./devin-connection";
export * from "./digicert-connection";
export * from "./dns-made-easy-connection";
export * from "./doppler-connection";
export * from "./external-infisical-connection";
export * from "./f5-big-ip-connection";
export * from "./fireworks-connection";
export * from "./flyio-connection";
export * from "./gcp-connection";
export * from "./github-connection";
export * from "./github-radar-connection";
export * from "./github-iac-connection";
export * from "./gitlab-connection";
export * from "./hasura-cloud-connection";
export * from "./hc-vault-connection";
export * from "./heroku-connection";
export * from "./redfish-connection";
export * from "./humanitec-connection";
export * from "./imperva-connection";
export * from "./incident-io-connection";
export * from "./linear-connection";
export * from "./jenkins-connection";
export * from "./coolify-connection";
export * from "./buildkite-connection";
export * from "./jira-connection";
export * from "./keeper-connection";
export * from "./kemp-loadmaster-connection";
export * from "./laravel-forge-connection";
export * from "./ldap-connection";
export * from "./litellm-connection";
export * from "./microsoft-intune-connection";
export * from "./mongodb-connection";
export * from "./mssql-connection";
export * from "./mysql-connection";
export * from "./netlify-connection";
export * from "./netscaler-connection";
export * from "./northflank-connection";
export * from "./nutanix-prism-central-connection";
export * from "./oci-connection";
export * from "./octopus-deploy-connection";
export * from "./okta-connection";
export * from "./ona-connection";
export * from "./open-ai-connection";
export * from "./open-router-connection";
export * from "./oracledb-connection";
export * from "./ovh-connection";
export * from "./palo-alto-networks-connection";
export * from "./portainer-connection";
export * from "./postgres-connection";
export * from "./powerdns-connection";
export * from "./rfc2136-connection";
export * from "./kubernetes-connection";
export * from "./qovery-connection";
export * from "./railway-connection";
export * from "./redis-connection";
export * from "./render-connection";
export * from "./rundeck-connection";
export * from "./azure-blob-storage-connection";
export * from "./s3-compatible-connection";
export * from "./salesforce-connection";
export * from "./servicenow-connection";
export * from "./smb-connection";
export * from "./snowflake-connection";
export * from "./spacelift-connection";
export * from "./ssh-connection";
export * from "./stripe-connection";
export * from "./supabase-connection";
export * from "./teamcity-connection";
export * from "./terraform-cloud-connection";
export * from "./travis-ci-connection";
export * from "./trigger-dev-connection";
export * from "./ultradns-connection";
export * from "./venafi-connection";
export * from "./venafi-tpp-connection";
export * from "./vercel-connection";
export * from "./windmill-connection";
export * from "./winrm-connection";
export * from "./zabbix-connection";

export type TAppConnection =
  | TAwsConnection
  | TGitHubConnection
  | TGitHubRadarConnection
  | TGitHubIacConnection
  | TGcpConnection
  | TAzureKeyVaultConnection
  | TAzureAppConfigurationConnection
  | TAzureClientSecretsConnection
  | TAzureDevOpsConnection
  | TAzureADCSConnection
  | TAdcsConnection
  | TDatabricksConnection
  | THumanitecConnection
  | TTerraformCloudConnection
  | TVercelConnection
  | TPostgresConnection
  | TMsSqlConnection
  | TMySqlConnection
  | TOracleDBConnection
  | TCamundaConnection
  | TWindmillConnection
  | TAuth0Connection
  | THCVaultConnection
  | TLdapConnection
  | TTeamCityConnection
  | TOCIConnection
  | TOnePassConnection
  | THerokuConnection
  | TLaravelForgeConnection
  | TOctopusDeployConnection
  | TRenderConnection
  | TFlyioConnection
  | TGitLabConnection
  | TCloudflareConnection
  | TBitbucketConnection
  | TZabbixConnection
  | TRailwayConnection
  | TChecklyConnection
  | TSupabaseConnection
  | TDigitalOceanConnection
  | TNetlifyConnection
  | TNorthflankConnection
  | TOktaConnection
  | TRedisConnection
  | TMongoDBConnection
  | TChefConnection
  | TDNSMadeEasyConnection
  | TUltraDNSConnection
  | TAzureDNSConnection
  | TSshConnection
  | TDbtConnection
  | TSmbConnection
  | TWinRMConnection
  | TOpenRouterConnection
  | TOpenAIConnection
  | TAnthropicConnection
  | TCircleCIConnection
  | TCloud66Connection
  | TAzureEntraIdConnection
  | TMicrosoftIntuneConnection
  | TVenafiConnection
  | TVenafiTppConnection
  | TExternalInfisicalConnection
  | TNetScalerConnection
  | TPaloAltoNetworksConnection
  | TKempLoadMasterConnection
  | TImpervaConnection
  | TDopplerConnection
  | TOvhConnection
  | TDevinConnection
  | TSentinelOneConnection
  | TOnaConnection
  | TDigiCertConnection
  | TGoDaddyConnection
  | TZeroSslConnection
  | TTravisCIConnection
  | TSalesforceConnection
  | TSnowflakeConnection
  | TDatadogConnection
  | TF5BigIpConnection
  | TConvexConnection
  | TTriggerDevConnection
  | TRundeckConnection
  | TPortainerConnection
  | THasuraCloudConnection
  | TQoveryConnection
  | TLiteLLMConnection
  | TFireworksConnection
  | TNutanixPrismCentralConnection
  | TPowerDnsConnection
  | TSpaceliftConnection
  | TDaytonaConnection
  | TDenoDeployConnection
  | TStripeConnection
  | TKeeperConnection
  | TRedfishConnection
  | TServiceNowConnection
  | TS3CompatibleConnection
  | TAzureBlobStorageConnection
  | TJiraConnection
  | TClickHouseConnection
  | TIncidentIoConnection
  | TLinearConnection
  | TJenkinsConnection
  | TCoolifyConnection
  | TBuildkiteConnection
  | TRfc2136Connection
  | TKubernetesConnection;

export type TAvailableAppConnection = Pick<TAppConnection, "name" | "id" | "projectId"> & {
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
};

export type TListAppConnections<T extends TAppConnection> = { appConnections: T[] };
// scott: we will need this once we have individual app connection page
// export type TGetAppConnection<T extends TAppConnection> = { appConnection: T };
export type TAppConnectionOptions = { appConnectionOptions: TAppConnectionOption[] };
export type TAppConnectionResponse = { appConnection: TAppConnection };
export type TAvailableAppConnectionsResponse = { appConnections: TAvailableAppConnection[] };

export type TCreateAppConnectionDTO = Pick<
  TAppConnection,
  | "name"
  | "credentials"
  | "method"
  | "app"
  | "description"
  | "isPlatformManagedCredentials"
  | "gatewayId"
  | "gatewayPoolId"
  | "projectId"
> & {
  configuration?: Record<string, unknown>;
};

export type TUpdateAppConnectionDTO = Partial<
  Pick<
    TAppConnection,
    | "name"
    | "credentials"
    | "description"
    | "isPlatformManagedCredentials"
    | "gatewayId"
    | "gatewayPoolId"
  >
> & {
  connectionId: string;
  app: AppConnection;
  isAutoRotationEnabled?: boolean;
  rotation?: {
    rotationInterval?: number;
    rotateAtUtc?: { hours: number; minutes: number };
  };
  configuration?: Record<string, unknown>;
};

export type TDeleteAppConnectionDTO = {
  app: AppConnection;
  connectionId: string;
};

export type TRotateAppConnectionCredentialsDTO = {
  app: AppConnection;
  connectionId: string;
  projectId?: string;
};

// scott: we will need this once we have individual app connection page
// export type TAppConnectionMap = {
//   [AppConnection.AWS]: TAwsConnection;
//   [AppConnection.GitHub]: TGitHubConnection;
//   [AppConnection.GitHubRadar]: TGitHubRadarConnection;
//   [AppConnection.GitHubIac]: TGitHubIacConnection;
//   [AppConnection.GCP]: TGcpConnection;
//   [AppConnection.AzureKeyVault]: TAzureKeyVaultConnection;
//   [AppConnection.AzureAppConfiguration]: TAzureAppConfigurationConnection;
//   [AppConnection.AzureClientSecrets]: TAzureClientSecretsConnection;
//   [AppConnection.AzureDevOps]: TAzureDevOpsConnection;
//   [AppConnection.AzureADCS]: TAzureADCSConnection;
//   [AppConnection.Databricks]: TDatabricksConnection;
//   [AppConnection.Humanitec]: THumanitecConnection;
//   [AppConnection.TerraformCloud]: TTerraformCloudConnection;
//   [AppConnection.Vercel]: TVercelConnection;
//   [AppConnection.Postgres]: TPostgresConnection;
//   [AppConnection.MsSql]: TMsSqlConnection;
//   [AppConnection.MySql]: TMySqlConnection;
//   [AppConnection.OracleDB]: TOracleDBConnection;
//   [AppConnection.Camunda]: TCamundaConnection;
//   [AppConnection.Windmill]: TWindmillConnection;
//   [AppConnection.Auth0]: TAuth0Connection;
//   [AppConnection.HCVault]: THCVaultConnection;
//   [AppConnection.LDAP]: TLdapConnection;
//   [AppConnection.TeamCity]: TTeamCityConnection;
//   [AppConnection.OCI]: TOCIConnection;
//   [AppConnection.OnePass]: TOnePassConnection;
//   [AppConnection.Heroku]: THerokuConnection;
//   [AppConnection.Render]: TRenderConnection;
//   [AppConnection.Flyio]: TFlyioConnection;
//   [AppConnection.GitLab]: TGitLabConnection;
//   [AppConnection.Cloudflare]: TCloudflareConnection;
//   [AppConnection.Bitbucket]: TBitbucketConnection;
//   [AppConnection.Zabbix]: TZabbixConnection;
//   [AppConnection.Railway]: TRailwayConnection;
//   [AppConnection.Checkly]: TChecklyConnection;
//   [AppConnection.Supabase]: TSupabaseConnection;
//   [AppConnection.DigitalOcean]: TDigitalOceanConnection;
//   [AppConnection.Netlify]: TNetlifyConnection;
//   [AppConnection.Okta]: TOktaConnection;
// };

// scott: we will need this once we have individual app connection page
// export type AppConnectionUsage = {
//   projects: Array<{
//     id: string;
//     name: string;
//     slug: string;
//     type: ProjectType;
//     resources: {
//       secretSyncs: Array<{ id: string; name: string }>;
//       externalCas: Array<{ id: string; name: string }>;
//       secretRotations: Array<{ id: string; name: string }>;
//       dataSources: Array<{ id: string; name: string }>;
//     };
//   }>;
// };
