import { ChefConnectionMethod } from "../../ee/models/providers/chef/chef-connection-enums";
import { OCIConnectionMethod } from "../../ee/models/providers/oci/oci-connection-enums";
import { OracleDBConnectionMethod } from "../../ee/models/providers/oracledb/oracledb-connection-enums";
import { AppConnectionProvider } from "./app-connection-enums";
import { TAppConnection } from "./app-connection-types";
import { OnePassConnectionMethod } from "./providers/1password/1password-connection-enums";
import { ADCSConnectionMethod } from "./providers/adcs/adcs-connection-enums";
import { AnthropicConnectionMethod } from "./providers/anthropic/anthropic-connection-enums";
import { Auth0ConnectionMethod } from "./providers/auth0/auth0-connection-enums";
import { AwsConnectionMethod } from "./providers/aws/aws-connection-enums";
import { AzureADCSConnectionMethod } from "./providers/azure-adcs/azure-adcs-connection-enums";
import { AzureAppConfigurationConnectionMethod } from "./providers/azure-app-configuration/azure-app-configuration-connection-enums";
import { AzureBlobStorageConnectionMethod } from "./providers/azure-blob-storage/azure-blob-storage-connection-enums";
import { AzureClientSecretsConnectionMethod } from "./providers/azure-client-secrets/azure-client-secrets-connection-enums";
import { AzureDevOpsConnectionMethod } from "./providers/azure-devops/azure-devops-enums";
import { AzureDnsConnectionMethod } from "./providers/azure-dns/azure-dns-connection-enums";
import { AzureEntraIdConnectionMethod } from "./providers/azure-entra-id/azure-entra-id-connection-enums";
import { AzureKeyVaultConnectionMethod } from "./providers/azure-key-vault/azure-key-vault-connection-enums";
import { BitbucketConnectionMethod } from "./providers/bitbucket/bitbucket-connection-enums";
import { BuildkiteConnectionMethod } from "./providers/buildkite/buildkite-connection-enums";
import { CamundaConnectionMethod } from "./providers/camunda/camunda-connection-enums";
import { ChecklyConnectionMethod } from "./providers/checkly/checkly-connection-constants";
import { CircleCIConnectionMethod } from "./providers/circleci/circleci-connection-enums";
import { ClickHouseConnectionMethod } from "./providers/clickhouse/clickhouse-connection-enums";
import { Cloud66ConnectionMethod } from "./providers/cloud-66/cloud-66-connection-enums";
import { CloudflareConnectionMethod } from "./providers/cloudflare/cloudflare-connection-enum";
import { ConvexConnectionMethod } from "./providers/convex/convex-connection-enums";
import { CoolifyConnectionMethod } from "./providers/coolify/coolify-connection-enums";
import { DatabricksConnectionMethod } from "./providers/databricks/databricks-connection-enums";
import { DatadogConnectionMethod } from "./providers/datadog/datadog-connection-enums";
import { DaytonaConnectionMethod } from "./providers/daytona/daytona-connection-enums";
import { DbtConnectionMethod } from "./providers/dbt/dbt-connection-constants";
import { DenoDeployConnectionMethod } from "./providers/deno-deploy/deno-deploy-connection-enums";
import { DevinConnectionMethod } from "./providers/devin/devin-connection-enums";
import { DigiCertConnectionMethod } from "./providers/digicert/digicert-connection-enums";
import { DigitalOceanConnectionMethod } from "./providers/digital-ocean/digital-ocean-connection-constants";
import { DNSMadeEasyConnectionMethod } from "./providers/dns-made-easy/dns-made-easy-connection-enum";
import { DopplerConnectionMethod } from "./providers/doppler/doppler-connection-enums";
import { ExternalInfisicalConnectionMethod } from "./providers/external-infisical/external-infisical-connection-enums";
import { F5BigIpConnectionMethod } from "./providers/f5-big-ip/f5-big-ip-connection-enums";
import { FireworksConnectionMethod } from "./providers/fireworks/fireworks-connection-enums";
import { FlyioConnectionMethod } from "./providers/flyio/flyio-connection-enums";
import { GcpConnectionMethod } from "./providers/gcp/gcp-connection-enums";
import { GitHubIacConnectionMethod } from "./providers/github-iac/github-iac-connection-enums";
import { GitHubRadarConnectionMethod } from "./providers/github-radar/github-radar-connection-enums";
import { GitHubConnectionMethod } from "./providers/github/github-connection-enums";
import { GitLabConnectionMethod } from "./providers/gitlab/gitlab-connection-enums";
import { GoDaddyConnectionMethod } from "./providers/godaddy/godaddy-connection-enums";
import { HasuraCloudConnectionMethod } from "./providers/hasura-cloud/hasura-cloud-connection-enums";
import { HCVaultConnectionMethod } from "./providers/hc-vault/hc-vault-connection-enums";
import { HerokuConnectionMethod } from "./providers/heroku/heroku-connection-enums";
import { HumanitecConnectionMethod } from "./providers/humanitec/humanitec-connection-enums";
import { ImpervaConnectionMethod } from "./providers/imperva/imperva-connection-enums";
import { IncidentIoConnectionMethod } from "./providers/incident-io/incident-io-connection-enums";
import { JenkinsConnectionMethod } from "./providers/jenkins/jenkins-connection-enums";
import { JiraConnectionMethod } from "./providers/jira/jira-connection-enums";
import { KeeperConnectionMethod } from "./providers/keeper/keeper-connection-enums";
import { KempLoadMasterConnectionMethod } from "./providers/kemp-loadmaster/kemp-loadmaster-connection-enums";
import { KubernetesConnectionMethod } from "./providers/kubernetes/kubernetes-connection-enums";
import { LaravelForgeConnectionMethod } from "./providers/laravel-forge/laravel-forge-connection-enums";
import { LdapConnectionMethod } from "./providers/ldap/ldap-connection-enums";
import { LinearConnectionMethod } from "./providers/linear/linear-connection-enums";
import { LiteLLMConnectionMethod } from "./providers/litellm/litellm-connection-enums";
import { MicrosoftIntuneConnectionMethod } from "./providers/microsoft-intune/microsoft-intune-connection-enums";
import { MongoDBConnectionMethod } from "./providers/mongodb/mongodb-connection-enums";
import { MsSqlConnectionMethod } from "./providers/mssql/mssql-connection-enums";
import { MySqlConnectionMethod } from "./providers/mysql/mysql-connection-enums";
import { NetScalerConnectionMethod } from "./providers/netscaler/netscaler-connection-enums";
import { NorthflankConnectionMethod } from "./providers/northflank/northflank-connection-enums";
import { NutanixPrismCentralConnectionMethod } from "./providers/nutanix-prism-central/nutanix-prism-central-connection-enums";
import { OctopusDeployConnectionMethod } from "./providers/octopus-deploy/octopus-deploy-connection-enums";
import { OktaConnectionMethod } from "./providers/okta/okta-connection-enums";
import { OnaConnectionMethod } from "./providers/ona/ona-connection-enums";
import { OpenRouterConnectionMethod } from "./providers/open-router/open-router-connection-enums";
import { OpenAIConnectionMethod } from "./providers/openai/openai-connection-enums";
import { OVHConnectionMethod } from "./providers/ovh/ovh-connection-enums";
import { PaloAltoNetworksConnectionMethod } from "./providers/palo-alto-networks/palo-alto-networks-connection-enums";
import { PortainerConnectionMethod } from "./providers/portainer/portainer-connection-enums";
import { PostgresConnectionMethod } from "./providers/postgres/postgres-connection-enums";
import { PowerDnsConnectionMethod } from "./providers/powerdns/powerdns-connection-enums";
import { QoveryConnectionMethod } from "./providers/qovery/qovery-connection-enums";
import { RailwayConnectionMethod } from "./providers/railway/railway-connection-constants";
import { RedfishConnectionMethod } from "./providers/redfish/redfish-connection-enums";
import { RedisConnectionMethod } from "./providers/redis/redis-connection-enums";
import { RenderConnectionMethod } from "./providers/render/render-connection-enums";
import { Rfc2136ConnectionMethod } from "./providers/rfc2136/rfc2136-connection-enums";
import { RundeckConnectionMethod } from "./providers/rundeck/rundeck-connection-enums";
import { S3CompatibleConnectionMethod } from "./providers/s3-compatible/s3-compatible-connection-enums";
import { SalesforceConnectionMethod } from "./providers/salesforce/salesforce-connection-enums";
import { SentinelOneConnectionMethod } from "./providers/sentinelone/sentinelone-connection-enums";
import { ServiceNowConnectionMethod } from "./providers/servicenow/servicenow-connection-enums";
import { SmbConnectionMethod } from "./providers/smb/smb-connection-enums";
import { SnowflakeConnectionMethod } from "./providers/snowflake/snowflake-connection-enums";
import { SpaceliftConnectionMethod } from "./providers/spacelift/spacelift-connection-enums";
import { SshConnectionMethod } from "./providers/ssh/ssh-connection-enums";
import { StripeConnectionMethod } from "./providers/stripe/stripe-connection-enums";
import { SupabaseConnectionMethod } from "./providers/supabase/supabase-connection-constants";
import { TeamCityConnectionMethod } from "./providers/teamcity/teamcity-connection-enums";
import { TerraformCloudConnectionMethod } from "./providers/terraform-cloud/terraform-cloud-connection-enums";
import { TravisCIConnectionMethod } from "./providers/travis-ci/travis-ci-connection-enums";
import { TriggerDevConnectionMethod } from "./providers/trigger-dev/trigger-dev-connection-enums";
import { UltraDNSConnectionMethod } from "./providers/ultradns/ultradns-connection-enum";
import { VenafiTppConnectionMethod } from "./providers/venafi-tpp/venafi-tpp-connection-enums";
import { VenafiConnectionMethod } from "./providers/venafi/venafi-connection-enums";
import { VercelConnectionMethod } from "./providers/vercel/vercel-connection-enums";
import { WindmillConnectionMethod } from "./providers/windmill/windmill-connection-enums";
import { WinRMConnectionMethod } from "./providers/winrm/winrm-connection-enums";
import { ZabbixConnectionMethod } from "./providers/zabbix/zabbix-connection-enums";
import { ZeroSslConnectionMethod } from "./providers/zerossl/zerossl-connection-enums";

export const getAppConnectionMethodName = (method: TAppConnection["method"], app?: AppConnectionProvider) => {
  // ADCS shares the "username-password" value with other apps, but that method signs in with NTLM.
  if (app === AppConnectionProvider.ADCS && method === ADCSConnectionMethod.UsernamePassword) return "NTLM";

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
    case RailwayConnectionMethod.AccountToken:
      return "Account Token";
    case RailwayConnectionMethod.TeamToken:
      return "Team Token";
    case RailwayConnectionMethod.ProjectToken:
      return "Project Token";
    default:
      // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
      throw new Error(`Unhandled App Connection Method: ${method}`);
  }
};
