import { AppConnection } from "@app/hooks/api/appConnections/enums";

export type TAppConnectionOptionBase = {
  name: string;
  methods: string[];
  supportsPlatformManagement?: boolean;
};

export type TAwsConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.AWS;
  accessKeyId?: string;
};

export type TGitHubConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.GitHub;
  oauthClientId?: string;
  appClientSlug?: string;
};

export type TGitHubRadarConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.GitHubRadar;
  appClientSlug?: string;
};
export type TGitHubIacConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.GitHubIac;
  appClientSlug?: string;
};

export type TGcpConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.GCP;
};

export type TAzureKeyVaultConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.AzureKeyVault;
  oauthClientId?: string;
};

export type TAzureAppConfigurationConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.AzureAppConfiguration;
  oauthClientId?: string;
};

export type TAzureClientSecretsConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.AzureClientSecrets;
  oauthClientId?: string;
};

export type TDatabricksConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Databricks;
};

export type TAzureEntraIdConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.AzureEntraId;
};

export type TMicrosoftIntuneConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.MicrosoftIntune;
};

export type TAzureDevOpsConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.AzureDevOps;
  oauthClientId?: string;
};

export type THumanitecConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Humanitec;
};

export type TTerraformCloudConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.TerraformCloud;
};

export type TVercelConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Vercel;
};

export type TPostgresConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Postgres;
};

export type TMsSqlConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.MsSql;
};

export type TMySqlConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.MySql;
};

export type TOracleDBConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.OracleDB;
};

export type TCamundaConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Camunda;
};

export type TWindmillConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Windmill;
};

export type TAuth0ConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Auth0;
};

export type THCVaultConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.HCVault;
};

export type TOctopusDeployConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.OctopusDeploy;
};

export type TQoveryConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Qovery;
};

export type TLdapConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.LDAP;
};

export type TTeamCityConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.TeamCity;
};

export type TOCIConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.OCI;
};

export type THerokuConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Heroku;
  oauthClientId?: string;
};

export type TStripeConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Stripe;
  oauthClientId?: string;
  oauthAuthorizeUrl?: string;
};

export type TOnePassConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.OnePass;
};

export type TRenderConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Render;
};

export type TFlyioConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Flyio;
};

export type TGitlabConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.GitLab;
  oauthClientId?: string;
};

export type TCloudflareConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Cloudflare;
};

export type TBitbucketConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Bitbucket;
};

export type TZabbixConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Zabbix;
};

export type TRailwayConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Railway;
};

export type TChecklyConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Checkly;
};

export type TChefConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Chef;
};

export type TSupabaseConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Supabase;
};

export type TDigitalOceanConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.DigitalOcean;
};

export type TNetlifyConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Netlify;
};

export type TOktaConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Okta;
};

export type TLaravelForgeConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.LaravelForge;
};

export type TNorthflankConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Northflank;
};

export type TAzureAdCsConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.AzureADCS;
};

export type TAdcsConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.ADCS;
};

export type TRedisConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Redis;
};

export type TMongoDBConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.MongoDB;
};

export type TDNSMadeEasyConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.DNSMadeEasy;
};

export type TUltraDNSConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.UltraDNS;
};

export type TAzureDNSConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.AzureDNS;
};

export type TPowerDnsConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.PowerDns;
};

export type TSshConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.SSH;
};

export type TDbtConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Dbt;
};

export type TSmbConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.SMB;
};

export type TWinRMConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.WinRM;
};

export type TOpenRouterConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.OpenRouter;
};

export type TOpenAIConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.OpenAI;
};

export type TCircleCISyncConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.CircleCI;
};

export type TCloud66ConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Cloud66;
};

export type TVenafiConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Venafi;
};

export type TVenafiTppConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.VenafiTpp;
};

export type TExternalInfisicalConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.ExternalInfisical;
};

export type TDopplerConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Doppler;
};
export type TNetScalerConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.NetScaler;
};

export type TPaloAltoNetworksConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.PaloAltoNetworks;
};

export type TKeeperConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Keeper;
};

export type TKempLoadMasterConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.KempLoadMaster;
};

export type TImpervaConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Imperva;
};

export type TAnthropicConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Anthropic;
};

export type TLiteLLMConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.LiteLLM;
};
export type TFireworksConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Fireworks;
};

export type TOvhConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.OVH;
};
export type TDevinConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Devin;
};

export type TSentinelOneConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.SentinelOne;
};

export type TOnaConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Ona;
};

export type TDigiCertConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.DigiCert;
};

export type TGoDaddyConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.GoDaddy;
};

export type TZeroSslConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.ZeroSSL;
};

export type TTravisCIConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.TravisCI;
};

export type TSalesforceConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Salesforce;
};

export type TSnowflakeConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Snowflake;
};

export type TDatadogConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Datadog;
};

export type TF5BigIpConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.F5BigIp;
};

export type TRedfishConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Redfish;
};

export type TConvexConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Convex;
};

export type TRundeckConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Rundeck;
};

export type TPortainerConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Portainer;
};

export type TTriggerDevConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.TriggerDev;
};

export type THasuraCloudConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.HasuraCloud;
};

export type TNutanixPrismCentralConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.NutanixPrismCentral;
};

export type TSpaceliftConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Spacelift;
};

export type TDaytonaConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Daytona;
};

export type TServiceNowConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.ServiceNow;
};

export type TDenoDeployConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.DenoDeploy;
};

export type TS3CompatibleConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.S3Compatible;
};

export type TAzureBlobStorageConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.AzureBlobStorage;
};

export type TJiraConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Jira;
};

export type TClickHouseConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.ClickHouse;
};

export type TIncidentIoConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.IncidentIo;
};

export type TLinearConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Linear;
};

export type TJenkinsConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Jenkins;
};

export type TCoolifyConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Coolify;
};

export type TBuildkiteConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Buildkite;
};

export type TRfc2136ConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Rfc2136;
};

export type TKubernetesConnectionOption = TAppConnectionOptionBase & {
  app: AppConnection.Kubernetes;
};

export type TAppConnectionOption =
  | TAwsConnectionOption
  | TGitHubConnectionOption
  | TGitHubRadarConnectionOption
  | TGitHubIacConnectionOption
  | TGcpConnectionOption
  | TAzureAppConfigurationConnectionOption
  | TAzureKeyVaultConnectionOption
  | TAzureClientSecretsConnectionOption
  | TAzureDevOpsConnectionOption
  | TDatabricksConnectionOption
  | THumanitecConnectionOption
  | TTerraformCloudConnectionOption
  | TVercelConnectionOption
  | TPostgresConnectionOption
  | TMsSqlConnectionOption
  | TMySqlConnectionOption
  | TOracleDBConnectionOption
  | TCamundaConnectionOption
  | TWindmillConnectionOption
  | TAuth0ConnectionOption
  | THCVaultConnectionOption
  | TLdapConnectionOption
  | TTeamCityConnectionOption
  | TOCIConnectionOption
  | TOnePassConnectionOption
  | THerokuConnectionOption
  | TStripeConnectionOption
  | TRenderConnectionOption
  | TFlyioConnectionOption
  | TGitlabConnectionOption
  | TCloudflareConnectionOption
  | TBitbucketConnectionOption
  | TZabbixConnectionOption
  | TRailwayConnectionOption
  | TChecklyConnectionOption
  | TSupabaseConnectionOption
  | TDigitalOceanConnectionOption
  | TNetlifyConnectionOption
  | TNorthflankConnectionOption
  | TOktaConnectionOption
  | TOpenRouterConnectionOption
  | TOpenAIConnectionOption
  | TCircleCISyncConnectionOption
  | TCloud66ConnectionOption
  | TAzureAdCsConnectionOption
  | TAdcsConnectionOption
  | TLaravelForgeConnectionOption
  | TRedisConnectionOption
  | TMongoDBConnectionOption
  | TChefConnectionOption
  | TDNSMadeEasyConnectionOption
  | TUltraDNSConnectionOption
  | TAzureDNSConnectionOption
  | TPowerDnsConnectionOption
  | TOctopusDeployConnectionOption
  | TSshConnectionOption
  | TDbtConnectionOption
  | TSmbConnectionOption
  | TWinRMConnectionOption
  | TAzureEntraIdConnectionOption
  | TMicrosoftIntuneConnectionOption
  | TVenafiConnectionOption
  | TVenafiTppConnectionOption
  | TExternalInfisicalConnectionOption
  | TDopplerConnectionOption
  | TNetScalerConnectionOption
  | TPaloAltoNetworksConnectionOption
  | TKeeperConnectionOption
  | TKempLoadMasterConnectionOption
  | TImpervaConnectionOption
  | TAnthropicConnectionOption
  | TOvhConnectionOption
  | TDevinConnectionOption
  | TSentinelOneConnectionOption
  | TOnaConnectionOption
  | TDigiCertConnectionOption
  | TGoDaddyConnectionOption
  | TZeroSslConnectionOption
  | TTravisCIConnectionOption
  | TSalesforceConnectionOption
  | TSnowflakeConnectionOption
  | TDatadogConnectionOption
  | TF5BigIpConnectionOption
  | TRedfishConnectionOption
  | TConvexConnectionOption
  | TTriggerDevConnectionOption
  | TRundeckConnectionOption
  | TPortainerConnectionOption
  | THasuraCloudConnectionOption
  | TQoveryConnectionOption
  | TLiteLLMConnectionOption
  | TFireworksConnectionOption
  | TNutanixPrismCentralConnectionOption
  | TSpaceliftConnectionOption
  | TDaytonaConnectionOption
  | TServiceNowConnectionOption
  | TDenoDeployConnectionOption
  | TS3CompatibleConnectionOption
  | TAzureBlobStorageConnectionOption
  | TJiraConnectionOption
  | TClickHouseConnectionOption
  | TIncidentIoConnectionOption
  | TLinearConnectionOption
  | TJenkinsConnectionOption
  | TCoolifyConnectionOption
  | TBuildkiteConnectionOption
  | TRfc2136ConnectionOption
  | TKubernetesConnectionOption;

export type TAppConnectionOptionMap = {
  [AppConnection.AWS]: TAwsConnectionOption;
  [AppConnection.GitHub]: TGitHubConnectionOption;
  [AppConnection.GitHubRadar]: TGitHubRadarConnectionOption;
  [AppConnection.GitHubIac]: TGitHubIacConnectionOption;
  [AppConnection.GCP]: TGcpConnectionOption;
  [AppConnection.AzureKeyVault]: TAzureKeyVaultConnectionOption;
  [AppConnection.AzureAppConfiguration]: TAzureAppConfigurationConnectionOption;
  [AppConnection.AzureClientSecrets]: TAzureClientSecretsConnectionOption;
  [AppConnection.AzureDevOps]: TAzureDevOpsConnectionOption;
  [AppConnection.Databricks]: TDatabricksConnectionOption;
  [AppConnection.Humanitec]: THumanitecConnectionOption;
  [AppConnection.TerraformCloud]: TTerraformCloudConnectionOption;
  [AppConnection.Vercel]: TVercelConnectionOption;
  [AppConnection.Postgres]: TPostgresConnectionOption;
  [AppConnection.MsSql]: TMsSqlConnectionOption;
  [AppConnection.MySql]: TMySqlConnectionOption;
  [AppConnection.OracleDB]: TOracleDBConnectionOption;
  [AppConnection.Camunda]: TCamundaConnectionOption;
  [AppConnection.Windmill]: TWindmillConnectionOption;
  [AppConnection.Auth0]: TAuth0ConnectionOption;
  [AppConnection.HCVault]: THCVaultConnectionOption;
  [AppConnection.LDAP]: TLdapConnectionOption;
  [AppConnection.TeamCity]: TTeamCityConnectionOption;
  [AppConnection.OCI]: TOCIConnectionOption;
  [AppConnection.OnePass]: TOnePassConnectionOption;
  [AppConnection.Heroku]: THerokuConnectionOption;
  [AppConnection.Stripe]: TStripeConnectionOption;
  [AppConnection.Render]: TRenderConnectionOption;
  [AppConnection.Flyio]: TFlyioConnectionOption;
  [AppConnection.GitLab]: TGitlabConnectionOption;
  [AppConnection.Cloudflare]: TCloudflareConnectionOption;
  [AppConnection.DNSMadeEasy]: TDNSMadeEasyConnectionOption;
  [AppConnection.UltraDNS]: TUltraDNSConnectionOption;
  [AppConnection.Bitbucket]: TBitbucketConnectionOption;
  [AppConnection.Zabbix]: TZabbixConnectionOption;
  [AppConnection.Railway]: TRailwayConnectionOption;
  [AppConnection.Checkly]: TChecklyConnectionOption;
  [AppConnection.Supabase]: TSupabaseConnectionOption;
  [AppConnection.DigitalOcean]: TDigitalOceanConnectionOption;
  [AppConnection.Netlify]: TNetlifyConnectionOption;
  [AppConnection.Northflank]: TNorthflankConnectionOption;
  [AppConnection.Okta]: TOktaConnectionOption;
  [AppConnection.OpenRouter]: TOpenRouterConnectionOption;
  [AppConnection.OpenAI]: TOpenAIConnectionOption;
  [AppConnection.AzureADCS]: TAzureAdCsConnectionOption;
  [AppConnection.ADCS]: TAdcsConnectionOption;
  [AppConnection.Redis]: TRedisConnectionOption;
  [AppConnection.MongoDB]: TMongoDBConnectionOption;
  [AppConnection.LaravelForge]: TLaravelForgeConnectionOption;
  [AppConnection.Chef]: TChefConnectionOption;
  [AppConnection.AzureDNS]: TAzureDNSConnectionOption;
  [AppConnection.PowerDns]: TPowerDnsConnectionOption;
  [AppConnection.OctopusDeploy]: TOctopusDeployConnectionOption;
  [AppConnection.SSH]: TSshConnectionOption;
  [AppConnection.Dbt]: TDbtConnectionOption;
  [AppConnection.SMB]: TSmbConnectionOption;
  [AppConnection.WinRM]: TWinRMConnectionOption;
  [AppConnection.CircleCI]: TCircleCISyncConnectionOption;
  [AppConnection.Cloud66]: TCloud66ConnectionOption;
  [AppConnection.AzureEntraId]: TAzureEntraIdConnectionOption;
  [AppConnection.MicrosoftIntune]: TMicrosoftIntuneConnectionOption;
  [AppConnection.Venafi]: TVenafiConnectionOption;
  [AppConnection.VenafiTpp]: TVenafiTppConnectionOption;
  [AppConnection.ExternalInfisical]: TExternalInfisicalConnectionOption;
  [AppConnection.Doppler]: TDopplerConnectionOption;
  [AppConnection.NetScaler]: TNetScalerConnectionOption;
  [AppConnection.PaloAltoNetworks]: TPaloAltoNetworksConnectionOption;
  [AppConnection.Keeper]: TKeeperConnectionOption;
  [AppConnection.KempLoadMaster]: TKempLoadMasterConnectionOption;
  [AppConnection.Imperva]: TImpervaConnectionOption;
  [AppConnection.Anthropic]: TAnthropicConnectionOption;
  [AppConnection.OVH]: TOvhConnectionOption;
  [AppConnection.Devin]: TDevinConnectionOption;
  [AppConnection.SentinelOne]: TSentinelOneConnectionOption;
  [AppConnection.Ona]: TOnaConnectionOption;
  [AppConnection.DigiCert]: TDigiCertConnectionOption;
  [AppConnection.GoDaddy]: TGoDaddyConnectionOption;
  [AppConnection.ZeroSSL]: TZeroSslConnectionOption;
  [AppConnection.TravisCI]: TTravisCIConnectionOption;
  [AppConnection.Salesforce]: TSalesforceConnectionOption;
  [AppConnection.Snowflake]: TSnowflakeConnectionOption;
  [AppConnection.Datadog]: TDatadogConnectionOption;
  [AppConnection.F5BigIp]: TF5BigIpConnectionOption;
  [AppConnection.Redfish]: TRedfishConnectionOption;
  [AppConnection.Convex]: TConvexConnectionOption;
  [AppConnection.TriggerDev]: TTriggerDevConnectionOption;
  [AppConnection.Rundeck]: TRundeckConnectionOption;
  [AppConnection.Portainer]: TPortainerConnectionOption;
  [AppConnection.HasuraCloud]: THasuraCloudConnectionOption;
  [AppConnection.Qovery]: TQoveryConnectionOption;
  [AppConnection.LiteLLM]: TLiteLLMConnectionOption;
  [AppConnection.Fireworks]: TFireworksConnectionOption;
  [AppConnection.NutanixPrismCentral]: TNutanixPrismCentralConnectionOption;
  [AppConnection.Spacelift]: TSpaceliftConnectionOption;
  [AppConnection.Daytona]: TDaytonaConnectionOption;
  [AppConnection.ServiceNow]: TServiceNowConnectionOption;
  [AppConnection.DenoDeploy]: TDenoDeployConnectionOption;
  [AppConnection.S3Compatible]: TS3CompatibleConnectionOption;
  [AppConnection.AzureBlobStorage]: TAzureBlobStorageConnectionOption;
  [AppConnection.Jira]: TJiraConnectionOption;
  [AppConnection.ClickHouse]: TClickHouseConnectionOption;
  [AppConnection.IncidentIo]: TIncidentIoConnectionOption;
  [AppConnection.Linear]: TLinearConnectionOption;
  [AppConnection.Jenkins]: TJenkinsConnectionOption;
  [AppConnection.Coolify]: TCoolifyConnectionOption;
  [AppConnection.Buildkite]: TBuildkiteConnectionOption;
  [AppConnection.Rfc2136]: TRfc2136ConnectionOption;
  [AppConnection.Kubernetes]: TKubernetesConnectionOption;
};
