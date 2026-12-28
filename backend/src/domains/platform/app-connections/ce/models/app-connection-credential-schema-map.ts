import { ValidateChefConnectionCredentialsSchema } from "../../ee/models/providers/chef/chef-connection-schemas";
import { ValidateOCIConnectionCredentialsSchema } from "../../ee/models/providers/oci/oci-connection-schemas";
import { ValidateOracleDBConnectionCredentialsSchema } from "../../ee/models/providers/oracledb/oracledb-connection-schemas";
import { AppConnectionProvider } from "./app-connection-enums";
import { TValidateAppConnectionCredentialsSchema } from "./app-connection-types";
import { ValidateOnePassConnectionCredentialsSchema } from "./providers/1password/1password-connection-schemas";
import { ValidateADCSConnectionCredentialsSchema } from "./providers/adcs/adcs-connection-schemas";
import { ValidateAnthropicConnectionCredentialsSchema } from "./providers/anthropic/anthropic-connection-schemas";
import { ValidateAuth0ConnectionCredentialsSchema } from "./providers/auth0/auth0-connection-schemas";
import { ValidateAwsConnectionCredentialsSchema } from "./providers/aws/aws-connection-schemas";
import { ValidateAzureADCSConnectionCredentialsSchema } from "./providers/azure-adcs/azure-adcs-connection-schemas";
import { ValidateAzureAppConfigurationConnectionCredentialsSchema } from "./providers/azure-app-configuration/azure-app-configuration-connection-schemas";
import { ValidateAzureBlobStorageConnectionCredentialsSchema } from "./providers/azure-blob-storage/azure-blob-storage-connection-schemas";
import { ValidateAzureClientSecretsConnectionCredentialsSchema } from "./providers/azure-client-secrets/azure-client-secrets-connection-schemas";
import { ValidateAzureDevOpsConnectionCredentialsSchema } from "./providers/azure-devops/azure-devops-schemas";
import { ValidateAzureDnsConnectionCredentialsSchema } from "./providers/azure-dns/azure-dns-connection-schema";
import { ValidateAzureEntraIdConnectionCredentialsSchema } from "./providers/azure-entra-id/azure-entra-id-connection-schemas";
import { ValidateAzureKeyVaultConnectionCredentialsSchema } from "./providers/azure-key-vault/azure-key-vault-connection-schemas";
import { ValidateBitbucketConnectionCredentialsSchema } from "./providers/bitbucket/bitbucket-connection-schemas";
import { ValidateBuildkiteConnectionCredentialsSchema } from "./providers/buildkite/buildkite-connection-schemas";
import { ValidateCamundaConnectionCredentialsSchema } from "./providers/camunda/camunda-connection-schema";
import { ValidateChecklyConnectionCredentialsSchema } from "./providers/checkly/checkly-connection-schemas";
import { ValidateCircleCIConnectionCredentialsSchema } from "./providers/circleci/circleci-connection-schemas";
import { ValidateClickHouseConnectionCredentialsSchema } from "./providers/clickhouse/clickhouse-connection-schemas";
import { ValidateCloud66ConnectionCredentialsSchema } from "./providers/cloud-66/cloud-66-connection-schemas";
import { ValidateCloudflareConnectionCredentialsSchema } from "./providers/cloudflare/cloudflare-connection-schema";
import { ValidateConvexConnectionCredentialsSchema } from "./providers/convex/convex-connection-schemas";
import { ValidateCoolifyConnectionCredentialsSchema } from "./providers/coolify/coolify-connection-schemas";
import { ValidateDatabricksConnectionCredentialsSchema } from "./providers/databricks/databricks-connection-schemas";
import { ValidateDatadogConnectionCredentialsSchema } from "./providers/datadog/datadog-connection-schemas";
import { ValidateDaytonaConnectionCredentialsSchema } from "./providers/daytona/daytona-connection-schemas";
import { ValidateDbtConnectionCredentialsSchema } from "./providers/dbt/dbt-connection-schemas";
import { ValidateDenoDeployConnectionCredentialsSchema } from "./providers/deno-deploy/deno-deploy-connection-schemas";
import { ValidateDevinConnectionCredentialsSchema } from "./providers/devin/devin-connection-schemas";
import { ValidateDigiCertConnectionCredentialsSchema } from "./providers/digicert/digicert-connection-schemas";
import { ValidateDigitalOceanConnectionCredentialsSchema } from "./providers/digital-ocean/digital-ocean-connection-schemas";
import { ValidateDNSMadeEasyConnectionCredentialsSchema } from "./providers/dns-made-easy/dns-made-easy-connection-schema";
import { ValidateDopplerConnectionCredentialsSchema } from "./providers/doppler/doppler-connection-schema";
import { ValidateExternalInfisicalConnectionCredentialsSchema } from "./providers/external-infisical/external-infisical-connection-schemas";
import { ValidateF5BigIpConnectionCredentialsSchema } from "./providers/f5-big-ip/f5-big-ip-connection-schemas";
import { ValidateFireworksConnectionCredentialsSchema } from "./providers/fireworks/fireworks-connection-schemas";
import { ValidateFlyioConnectionCredentialsSchema } from "./providers/flyio/flyio-connection-schemas";
import { ValidateGcpConnectionCredentialsSchema } from "./providers/gcp/gcp-connection-schemas";
import { ValidateGitHubIacConnectionCredentialsSchema } from "./providers/github-iac/github-iac-connection-schemas";
import { ValidateGitHubRadarConnectionCredentialsSchema } from "./providers/github-radar/github-radar-connection-schemas";
import { ValidateGitHubConnectionCredentialsSchema } from "./providers/github/github-connection-schemas";
import { ValidateGitLabConnectionCredentialsSchema } from "./providers/gitlab/gitlab-connection-schemas";
import { ValidateGoDaddyConnectionCredentialsSchema } from "./providers/godaddy/godaddy-connection-schemas";
import { ValidateHasuraCloudConnectionCredentialsSchema } from "./providers/hasura-cloud/hasura-cloud-connection-schemas";
import { ValidateHCVaultConnectionCredentialsSchema } from "./providers/hc-vault/hc-vault-connection-schemas";
import { ValidateHerokuConnectionCredentialsSchema } from "./providers/heroku/heroku-connection-schemas";
import { ValidateHumanitecConnectionCredentialsSchema } from "./providers/humanitec/humanitec-connection-schemas";
import { ValidateImpervaConnectionCredentialsSchema } from "./providers/imperva/imperva-connection-schemas";
import { ValidateIncidentIoConnectionCredentialsSchema } from "./providers/incident-io/incident-io-connection-schemas";
import { ValidateJenkinsConnectionCredentialsSchema } from "./providers/jenkins/jenkins-connection-schemas";
import { ValidateJiraConnectionCredentialsSchema } from "./providers/jira/jira-connection-schemas";
import { ValidateKeeperConnectionCredentialsSchema } from "./providers/keeper/keeper-connection-schemas";
import { ValidateKempLoadMasterConnectionCredentialsSchema } from "./providers/kemp-loadmaster/kemp-loadmaster-connection-schemas";
import { ValidateKubernetesConnectionCredentialsSchema } from "./providers/kubernetes/kubernetes-connection-schemas";
import { ValidateLaravelForgeConnectionCredentialsSchema } from "./providers/laravel-forge/laravel-forge-connection-schemas";
import { ValidateLdapConnectionCredentialsSchema } from "./providers/ldap/ldap-connection-schemas";
import { ValidateLinearConnectionCredentialsSchema } from "./providers/linear/linear-connection-schemas";
import { ValidateLiteLLMConnectionCredentialsSchema } from "./providers/litellm/litellm-connection-schemas";
import { ValidateMicrosoftIntuneConnectionCredentialsSchema } from "./providers/microsoft-intune/microsoft-intune-connection-schemas";
import { ValidateMongoDBConnectionCredentialsSchema } from "./providers/mongodb/mongodb-connection-schemas";
import { ValidateMsSqlConnectionCredentialsSchema } from "./providers/mssql/mssql-connection-schemas";
import { ValidateMySqlConnectionCredentialsSchema } from "./providers/mysql/mysql-connection-schemas";
import { ValidateNetlifyConnectionCredentialsSchema } from "./providers/netlify/netlify-connection-schemas";
import { ValidateNetScalerConnectionCredentialsSchema } from "./providers/netscaler/netscaler-connection-schemas";
import { ValidateNorthflankConnectionCredentialsSchema } from "./providers/northflank/northflank-connection-schemas";
import { ValidateNutanixPrismCentralConnectionCredentialsSchema } from "./providers/nutanix-prism-central/nutanix-prism-central-connection-schemas";
import { ValidateOctopusDeployConnectionCredentialsSchema } from "./providers/octopus-deploy/octopus-deploy-connection-schemas";
import { ValidateOktaConnectionCredentialsSchema } from "./providers/okta/okta-connection-schemas";
import { ValidateOnaConnectionCredentialsSchema } from "./providers/ona/ona-connection-schemas";
import { ValidateOpenRouterConnectionCredentialsSchema } from "./providers/open-router/open-router-connection-schemas";
import { ValidateOpenAIConnectionCredentialsSchema } from "./providers/openai/openai-connection-schemas";
import { ValidateOvhConnectionCredentialsSchema } from "./providers/ovh/ovh-connection-schemas";
import { ValidatePaloAltoNetworksConnectionCredentialsSchema } from "./providers/palo-alto-networks/palo-alto-networks-connection-schemas";
import { ValidatePortainerConnectionCredentialsSchema } from "./providers/portainer/portainer-connection-schemas";
import { ValidatePostgresConnectionCredentialsSchema } from "./providers/postgres/postgres-connection-schemas";
import { ValidatePowerDnsConnectionCredentialsSchema } from "./providers/powerdns/powerdns-connection-schemas";
import { ValidateQoveryConnectionCredentialsSchema } from "./providers/qovery/qovery-connection-schemas";
import { ValidateRailwayConnectionCredentialsSchema } from "./providers/railway/railway-connection-schemas";
import { ValidateRedfishConnectionCredentialsSchema } from "./providers/redfish/redfish-connection-schemas";
import { ValidateRedisConnectionCredentialsSchema } from "./providers/redis/redis-connection-schemas";
import { ValidateRenderConnectionCredentialsSchema } from "./providers/render/render-connection-schema";
import { ValidateRfc2136ConnectionCredentialsSchema } from "./providers/rfc2136/rfc2136-connection-schemas";
import { ValidateRundeckConnectionCredentialsSchema } from "./providers/rundeck/rundeck-connection-schemas";
import { ValidateS3CompatibleConnectionCredentialsSchema } from "./providers/s3-compatible/s3-compatible-connection-schemas";
import { ValidateSalesforceConnectionCredentialsSchema } from "./providers/salesforce/salesforce-connection-schemas";
import { ValidateSentinelOneConnectionCredentialsSchema } from "./providers/sentinelone/sentinelone-connection-schemas";
import { ValidateServiceNowConnectionCredentialsSchema } from "./providers/servicenow/servicenow-connection-schemas";
import { ValidateSmbConnectionCredentialsSchema } from "./providers/smb/smb-connection-schemas";
import { ValidateSnowflakeConnectionCredentialsSchema } from "./providers/snowflake/snowflake-connection-schemas";
import { ValidateSpaceliftConnectionCredentialsSchema } from "./providers/spacelift/spacelift-connection-schemas";
import { ValidateSshConnectionCredentialsSchema } from "./providers/ssh/ssh-connection-schemas";
import { ValidateStripeConnectionCredentialsSchema } from "./providers/stripe/stripe-connection-schemas";
import { ValidateSupabaseConnectionCredentialsSchema } from "./providers/supabase/supabase-connection-schemas";
import { ValidateTeamCityConnectionCredentialsSchema } from "./providers/teamcity/teamcity-connection-schemas";
import { ValidateTerraformCloudConnectionCredentialsSchema } from "./providers/terraform-cloud/terraform-cloud-connection-schemas";
import { ValidateTravisCIConnectionCredentialsSchema } from "./providers/travis-ci/travis-ci-connection-schemas";
import { ValidateTriggerDevConnectionCredentialsSchema } from "./providers/trigger-dev/trigger-dev-connection-schemas";
import { ValidateUltraDNSConnectionCredentialsSchema } from "./providers/ultradns/ultradns-connection-schema";
import { ValidateVenafiTppConnectionCredentialsSchema } from "./providers/venafi-tpp/venafi-tpp-connection-schemas";
import { ValidateVenafiConnectionCredentialsSchema } from "./providers/venafi/venafi-connection-schema";
import { ValidateVercelConnectionCredentialsSchema } from "./providers/vercel/vercel-connection-schemas";
import { ValidateWindmillConnectionCredentialsSchema } from "./providers/windmill/windmill-connection-schemas";
import { ValidateWinRMConnectionCredentialsSchema } from "./providers/winrm/winrm-connection-schemas";
import { ValidateZabbixConnectionCredentialsSchema } from "./providers/zabbix/zabbix-connection-schemas";
import { ValidateZeroSslConnectionCredentialsSchema } from "./providers/zerossl/zerossl-connection-schemas";

export const VALIDATE_APP_CONNECTION_CREDENTIALS_SCHEMA_MAP: Record<
  AppConnectionProvider,
  TValidateAppConnectionCredentialsSchema
> = {
  [AppConnectionProvider.AWS]: ValidateAwsConnectionCredentialsSchema,
  [AppConnectionProvider.GitHub]: ValidateGitHubConnectionCredentialsSchema,
  [AppConnectionProvider.GitHubRadar]: ValidateGitHubRadarConnectionCredentialsSchema,
  [AppConnectionProvider.GitHubIac]: ValidateGitHubIacConnectionCredentialsSchema,
  [AppConnectionProvider.GCP]: ValidateGcpConnectionCredentialsSchema,
  [AppConnectionProvider.AzureKeyVault]: ValidateAzureKeyVaultConnectionCredentialsSchema,
  [AppConnectionProvider.AzureAppConfiguration]: ValidateAzureAppConfigurationConnectionCredentialsSchema,
  [AppConnectionProvider.AzureDevOps]: ValidateAzureDevOpsConnectionCredentialsSchema,
  [AppConnectionProvider.AzureADCS]: ValidateAzureADCSConnectionCredentialsSchema,
  [AppConnectionProvider.ADCS]: ValidateADCSConnectionCredentialsSchema,
  [AppConnectionProvider.WinRM]: ValidateWinRMConnectionCredentialsSchema,
  [AppConnectionProvider.Databricks]: ValidateDatabricksConnectionCredentialsSchema,
  [AppConnectionProvider.Humanitec]: ValidateHumanitecConnectionCredentialsSchema,
  [AppConnectionProvider.TerraformCloud]: ValidateTerraformCloudConnectionCredentialsSchema,
  [AppConnectionProvider.Vercel]: ValidateVercelConnectionCredentialsSchema,
  [AppConnectionProvider.Postgres]: ValidatePostgresConnectionCredentialsSchema,
  [AppConnectionProvider.MsSql]: ValidateMsSqlConnectionCredentialsSchema,
  [AppConnectionProvider.MySql]: ValidateMySqlConnectionCredentialsSchema,
  [AppConnectionProvider.Camunda]: ValidateCamundaConnectionCredentialsSchema,
  [AppConnectionProvider.AzureClientSecrets]: ValidateAzureClientSecretsConnectionCredentialsSchema,
  [AppConnectionProvider.Windmill]: ValidateWindmillConnectionCredentialsSchema,
  [AppConnectionProvider.Auth0]: ValidateAuth0ConnectionCredentialsSchema,
  [AppConnectionProvider.HCVault]: ValidateHCVaultConnectionCredentialsSchema,
  [AppConnectionProvider.LDAP]: ValidateLdapConnectionCredentialsSchema,
  [AppConnectionProvider.TeamCity]: ValidateTeamCityConnectionCredentialsSchema,
  [AppConnectionProvider.OCI]: ValidateOCIConnectionCredentialsSchema,
  [AppConnectionProvider.OracleDB]: ValidateOracleDBConnectionCredentialsSchema,
  [AppConnectionProvider.OnePass]: ValidateOnePassConnectionCredentialsSchema,
  [AppConnectionProvider.Heroku]: ValidateHerokuConnectionCredentialsSchema,
  [AppConnectionProvider.HasuraCloud]: ValidateHasuraCloudConnectionCredentialsSchema,
  [AppConnectionProvider.Render]: ValidateRenderConnectionCredentialsSchema,
  [AppConnectionProvider.LaravelForge]: ValidateLaravelForgeConnectionCredentialsSchema,
  [AppConnectionProvider.Flyio]: ValidateFlyioConnectionCredentialsSchema,
  [AppConnectionProvider.TriggerDev]: ValidateTriggerDevConnectionCredentialsSchema,
  [AppConnectionProvider.GitLab]: ValidateGitLabConnectionCredentialsSchema,
  [AppConnectionProvider.Cloudflare]: ValidateCloudflareConnectionCredentialsSchema,
  [AppConnectionProvider.DNSMadeEasy]: ValidateDNSMadeEasyConnectionCredentialsSchema,
  [AppConnectionProvider.UltraDNS]: ValidateUltraDNSConnectionCredentialsSchema,
  [AppConnectionProvider.AzureDNS]: ValidateAzureDnsConnectionCredentialsSchema,
  [AppConnectionProvider.Zabbix]: ValidateZabbixConnectionCredentialsSchema,
  [AppConnectionProvider.Railway]: ValidateRailwayConnectionCredentialsSchema,
  [AppConnectionProvider.Bitbucket]: ValidateBitbucketConnectionCredentialsSchema,
  [AppConnectionProvider.Checkly]: ValidateChecklyConnectionCredentialsSchema,
  [AppConnectionProvider.Supabase]: ValidateSupabaseConnectionCredentialsSchema,
  [AppConnectionProvider.DigitalOcean]: ValidateDigitalOceanConnectionCredentialsSchema,
  [AppConnectionProvider.Netlify]: ValidateNetlifyConnectionCredentialsSchema,
  [AppConnectionProvider.Northflank]: ValidateNorthflankConnectionCredentialsSchema,
  [AppConnectionProvider.Okta]: ValidateOktaConnectionCredentialsSchema,
  [AppConnectionProvider.OpenRouter]: ValidateOpenRouterConnectionCredentialsSchema,
  [AppConnectionProvider.OpenAI]: ValidateOpenAIConnectionCredentialsSchema,
  [AppConnectionProvider.Redis]: ValidateRedisConnectionCredentialsSchema,
  [AppConnectionProvider.MongoDB]: ValidateMongoDBConnectionCredentialsSchema,
  [AppConnectionProvider.Chef]: ValidateChefConnectionCredentialsSchema,
  [AppConnectionProvider.OctopusDeploy]: ValidateOctopusDeployConnectionCredentialsSchema,
  [AppConnectionProvider.SSH]: ValidateSshConnectionCredentialsSchema,
  [AppConnectionProvider.Dbt]: ValidateDbtConnectionCredentialsSchema,
  [AppConnectionProvider.SMB]: ValidateSmbConnectionCredentialsSchema,
  [AppConnectionProvider.CircleCI]: ValidateCircleCIConnectionCredentialsSchema,
  [AppConnectionProvider.Cloud66]: ValidateCloud66ConnectionCredentialsSchema,
  [AppConnectionProvider.AzureEntraId]: ValidateAzureEntraIdConnectionCredentialsSchema,
  [AppConnectionProvider.MicrosoftIntune]: ValidateMicrosoftIntuneConnectionCredentialsSchema,
  [AppConnectionProvider.Venafi]: ValidateVenafiConnectionCredentialsSchema,
  [AppConnectionProvider.VenafiTpp]: ValidateVenafiTppConnectionCredentialsSchema,
  [AppConnectionProvider.ExternalInfisical]: ValidateExternalInfisicalConnectionCredentialsSchema,
  [AppConnectionProvider.Doppler]: ValidateDopplerConnectionCredentialsSchema,
  [AppConnectionProvider.NetScaler]: ValidateNetScalerConnectionCredentialsSchema,
  [AppConnectionProvider.PaloAltoNetworks]: ValidatePaloAltoNetworksConnectionCredentialsSchema,
  [AppConnectionProvider.KempLoadMaster]: ValidateKempLoadMasterConnectionCredentialsSchema,
  [AppConnectionProvider.Imperva]: ValidateImpervaConnectionCredentialsSchema,
  [AppConnectionProvider.Anthropic]: ValidateAnthropicConnectionCredentialsSchema,
  [AppConnectionProvider.OVH]: ValidateOvhConnectionCredentialsSchema,
  [AppConnectionProvider.Devin]: ValidateDevinConnectionCredentialsSchema,
  [AppConnectionProvider.Ona]: ValidateOnaConnectionCredentialsSchema,
  [AppConnectionProvider.DigiCert]: ValidateDigiCertConnectionCredentialsSchema,
  [AppConnectionProvider.GoDaddy]: ValidateGoDaddyConnectionCredentialsSchema,
  [AppConnectionProvider.ZeroSSL]: ValidateZeroSslConnectionCredentialsSchema,
  [AppConnectionProvider.TravisCI]: ValidateTravisCIConnectionCredentialsSchema,
  [AppConnectionProvider.Salesforce]: ValidateSalesforceConnectionCredentialsSchema,
  [AppConnectionProvider.Snowflake]: ValidateSnowflakeConnectionCredentialsSchema,
  [AppConnectionProvider.Datadog]: ValidateDatadogConnectionCredentialsSchema,
  [AppConnectionProvider.F5BigIp]: ValidateF5BigIpConnectionCredentialsSchema,
  [AppConnectionProvider.Convex]: ValidateConvexConnectionCredentialsSchema,
  [AppConnectionProvider.Rundeck]: ValidateRundeckConnectionCredentialsSchema,
  [AppConnectionProvider.Portainer]: ValidatePortainerConnectionCredentialsSchema,
  [AppConnectionProvider.Jenkins]: ValidateJenkinsConnectionCredentialsSchema,
  [AppConnectionProvider.Coolify]: ValidateCoolifyConnectionCredentialsSchema,
  [AppConnectionProvider.Buildkite]: ValidateBuildkiteConnectionCredentialsSchema,
  [AppConnectionProvider.Qovery]: ValidateQoveryConnectionCredentialsSchema,
  [AppConnectionProvider.LiteLLM]: ValidateLiteLLMConnectionCredentialsSchema,
  [AppConnectionProvider.Fireworks]: ValidateFireworksConnectionCredentialsSchema,
  [AppConnectionProvider.NutanixPrismCentral]: ValidateNutanixPrismCentralConnectionCredentialsSchema,
  [AppConnectionProvider.PowerDns]: ValidatePowerDnsConnectionCredentialsSchema,
  [AppConnectionProvider.Spacelift]: ValidateSpaceliftConnectionCredentialsSchema,
  [AppConnectionProvider.Daytona]: ValidateDaytonaConnectionCredentialsSchema,
  [AppConnectionProvider.DenoDeploy]: ValidateDenoDeployConnectionCredentialsSchema,
  [AppConnectionProvider.Stripe]: ValidateStripeConnectionCredentialsSchema,
  [AppConnectionProvider.Keeper]: ValidateKeeperConnectionCredentialsSchema,
  [AppConnectionProvider.Redfish]: ValidateRedfishConnectionCredentialsSchema,
  [AppConnectionProvider.ServiceNow]: ValidateServiceNowConnectionCredentialsSchema,
  [AppConnectionProvider.S3Compatible]: ValidateS3CompatibleConnectionCredentialsSchema,
  [AppConnectionProvider.AzureBlobStorage]: ValidateAzureBlobStorageConnectionCredentialsSchema,
  [AppConnectionProvider.Jira]: ValidateJiraConnectionCredentialsSchema,
  [AppConnectionProvider.ClickHouse]: ValidateClickHouseConnectionCredentialsSchema,
  [AppConnectionProvider.IncidentIo]: ValidateIncidentIoConnectionCredentialsSchema,
  [AppConnectionProvider.SentinelOne]: ValidateSentinelOneConnectionCredentialsSchema,
  [AppConnectionProvider.Linear]: ValidateLinearConnectionCredentialsSchema,
  [AppConnectionProvider.Rfc2136]: ValidateRfc2136ConnectionCredentialsSchema,
  [AppConnectionProvider.Kubernetes]: ValidateKubernetesConnectionCredentialsSchema
};
