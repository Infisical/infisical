import { TGatewayConnectionService, TGatewayReadService } from "@app/domains/platform/gateway/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";

import {
  TChefConnection,
  TChefConnectionConfig,
  TChefConnectionInput,
  TValidateChefConnectionCredentialsSchema
} from "../../ee/models/providers/chef/chef-connection-types";
import {
  TOCIConnection,
  TOCIConnectionConfig,
  TOCIConnectionInput,
  TValidateOCIConnectionCredentialsSchema
} from "../../ee/models/providers/oci/oci-connection-types";
import {
  TOracleDBConnection,
  TOracleDBConnectionInput,
  TValidateOracleDBConnectionCredentialsSchema
} from "../../ee/models/providers/oracledb/oracledb-connection-types";
import { TAppConnectionRecord } from "./app-connection";
import { AWSRegion } from "./app-connection-enums";
import {
  TOnePassConnection,
  TOnePassConnectionConfig,
  TOnePassConnectionInput,
  TValidateOnePassConnectionCredentialsSchema
} from "./providers/1password/1password-connection-types";
import {
  TADCSConnection,
  TADCSConnectionConfig,
  TADCSConnectionInput,
  TValidateADCSConnectionCredentialsSchema
} from "./providers/adcs/adcs-connection-types";
import {
  TAnthropicConnection,
  TAnthropicConnectionConfig,
  TAnthropicConnectionInput,
  TValidateAnthropicConnectionCredentialsSchema
} from "./providers/anthropic/anthropic-connection-types";
import {
  TAuth0Connection,
  TAuth0ConnectionConfig,
  TAuth0ConnectionInput,
  TValidateAuth0ConnectionCredentialsSchema
} from "./providers/auth0/auth0-connection-types";
import {
  TAwsConnection,
  TAwsConnectionConfig,
  TAwsConnectionInput,
  TValidateAwsConnectionCredentialsSchema
} from "./providers/aws/aws-connection-types";
import {
  TAzureADCSConnection,
  TAzureADCSConnectionConfig,
  TAzureADCSConnectionInput,
  TValidateAzureADCSConnectionCredentialsSchema
} from "./providers/azure-adcs/azure-adcs-connection-types";
import {
  TAzureAppConfigurationConnection,
  TAzureAppConfigurationConnectionConfig,
  TAzureAppConfigurationConnectionInput,
  TValidateAzureAppConfigurationConnectionCredentialsSchema
} from "./providers/azure-app-configuration/azure-app-configuration-connection-types";
import {
  TAzureBlobStorageConnection,
  TAzureBlobStorageConnectionConfig,
  TAzureBlobStorageConnectionInput,
  TValidateAzureBlobStorageConnectionCredentialsSchema
} from "./providers/azure-blob-storage/azure-blob-storage-connection-types";
import {
  TAzureClientSecretsConnection,
  TAzureClientSecretsConnectionConfig,
  TAzureClientSecretsConnectionInput,
  TValidateAzureClientSecretsConnectionCredentialsSchema
} from "./providers/azure-client-secrets/azure-client-secrets-connection-types";
import {
  TAzureDevOpsConnection,
  TAzureDevOpsConnectionConfig,
  TAzureDevOpsConnectionInput,
  TValidateAzureDevOpsConnectionCredentialsSchema
} from "./providers/azure-devops/azure-devops-types";
import {
  TAzureDnsConnection,
  TAzureDnsConnectionConfig,
  TAzureDnsConnectionInput,
  TValidateAzureDnsConnectionCredentialsSchema
} from "./providers/azure-dns/azure-dns-connection-types";
import {
  TAzureEntraIdConnection,
  TAzureEntraIdConnectionConfig,
  TAzureEntraIdConnectionInput,
  TValidateAzureEntraIdConnectionCredentialsSchema
} from "./providers/azure-entra-id/azure-entra-id-connection-types";
import {
  TAzureKeyVaultConnection,
  TAzureKeyVaultConnectionConfig,
  TAzureKeyVaultConnectionInput,
  TValidateAzureKeyVaultConnectionCredentialsSchema
} from "./providers/azure-key-vault/azure-key-vault-connection-types";
import {
  TBitbucketConnection,
  TBitbucketConnectionConfig,
  TBitbucketConnectionInput,
  TValidateBitbucketConnectionCredentialsSchema
} from "./providers/bitbucket/bitbucket-connection-types";
import {
  TBuildkiteConnection,
  TBuildkiteConnectionConfig,
  TBuildkiteConnectionInput,
  TValidateBuildkiteConnectionCredentialsSchema
} from "./providers/buildkite/buildkite-connection-types";
import {
  TCamundaConnection,
  TCamundaConnectionConfig,
  TCamundaConnectionInput,
  TValidateCamundaConnectionCredentialsSchema
} from "./providers/camunda/camunda-connection-types";
import {
  TChecklyConnection,
  TChecklyConnectionConfig,
  TChecklyConnectionInput,
  TValidateChecklyConnectionCredentialsSchema
} from "./providers/checkly/checkly-connection-types";
import {
  TCircleCIConnection,
  TCircleCIConnectionConfig,
  TCircleCIConnectionInput,
  TValidateCircleCIConnectionCredentialsSchema
} from "./providers/circleci/circleci-connection-types";
import {
  TClickHouseConnection,
  TClickHouseConnectionConfig,
  TClickHouseConnectionInput,
  TValidateClickHouseConnectionCredentialsSchema
} from "./providers/clickhouse/clickhouse-connection-types";
import {
  TCloud66Connection,
  TCloud66ConnectionConfig,
  TCloud66ConnectionInput,
  TValidateCloud66ConnectionCredentialsSchema
} from "./providers/cloud-66/cloud-66-connection-types";
import {
  TCloudflareConnection,
  TCloudflareConnectionConfig,
  TCloudflareConnectionInput,
  TValidateCloudflareConnectionCredentialsSchema
} from "./providers/cloudflare/cloudflare-connection-types";
import {
  TConvexConnection,
  TConvexConnectionConfig,
  TConvexConnectionInput,
  TValidateConvexConnectionCredentialsSchema
} from "./providers/convex/convex-connection-types";
import {
  TCoolifyConnection,
  TCoolifyConnectionConfig,
  TCoolifyConnectionInput,
  TValidateCoolifyConnectionCredentialsSchema
} from "./providers/coolify/coolify-connection-types";
import {
  TDatabricksConnection,
  TDatabricksConnectionConfig,
  TDatabricksConnectionInput,
  TValidateDatabricksConnectionCredentialsSchema
} from "./providers/databricks/databricks-connection-types";
import {
  TDatadogConnection,
  TDatadogConnectionConfig,
  TDatadogConnectionInput,
  TValidateDatadogConnectionCredentialsSchema
} from "./providers/datadog/datadog-connection-types";
import {
  TDaytonaConnection,
  TDaytonaConnectionConfig,
  TDaytonaConnectionInput,
  TValidateDaytonaConnectionCredentialsSchema
} from "./providers/daytona/daytona-connection-types";
import {
  TDbtConnection,
  TDbtConnectionConfig,
  TDbtConnectionInput,
  TValidateDbtConnectionCredentialsSchema
} from "./providers/dbt/dbt-connection-types";
import {
  TDevinConnection,
  TDevinConnectionConfig,
  TDevinConnectionInput,
  TValidateDevinConnectionCredentialsSchema
} from "./providers/devin/devin-connection-types";
import {
  TDigiCertConnection,
  TDigiCertConnectionConfig,
  TDigiCertConnectionInput,
  TValidateDigiCertConnectionCredentialsSchema
} from "./providers/digicert/digicert-connection-types";
import {
  TDigitalOceanConnection,
  TDigitalOceanConnectionConfig,
  TDigitalOceanConnectionInput,
  TValidateDigitalOceanCredentialsSchema
} from "./providers/digital-ocean/digital-ocean-connection-types";
import {
  TDNSMadeEasyConnection,
  TDNSMadeEasyConnectionConfig,
  TDNSMadeEasyConnectionInput,
  TValidateDNSMadeEasyConnectionCredentialsSchema
} from "./providers/dns-made-easy/dns-made-easy-connection-types";
import {
  TDopplerConnection,
  TDopplerConnectionConfig,
  TDopplerConnectionInput,
  TValidateDopplerConnectionCredentialsSchema
} from "./providers/doppler/doppler-connection-types";
import {
  TExternalInfisicalConnection,
  TExternalInfisicalConnectionConfig,
  TExternalInfisicalConnectionInput,
  TValidateExternalInfisicalConnectionCredentialsSchema
} from "./providers/external-infisical/external-infisical-connection-types";
import {
  TF5BigIpConnection,
  TF5BigIpConnectionConfig,
  TF5BigIpConnectionInput,
  TValidateF5BigIpConnectionCredentialsSchema
} from "./providers/f5-big-ip/f5-big-ip-connection-types";
import {
  TFireworksConnection,
  TFireworksConnectionConfig,
  TFireworksConnectionInput,
  TValidateFireworksConnectionCredentialsSchema
} from "./providers/fireworks/fireworks-connection-types";
import {
  TFlyioConnection,
  TFlyioConnectionConfig,
  TFlyioConnectionInput,
  TValidateFlyioConnectionCredentialsSchema
} from "./providers/flyio/flyio-connection-types";
import {
  TGcpConnection,
  TGcpConnectionConfig,
  TGcpConnectionInput,
  TValidateGcpConnectionCredentialsSchema
} from "./providers/gcp/gcp-connection-types";
import {
  TGitHubRadarConnection,
  TGitHubRadarConnectionConfig,
  TGitHubRadarConnectionInput,
  TValidateGitHubRadarConnectionCredentialsSchema
} from "./providers/github-radar/github-radar-connection-types";
import {
  TGitHubConnection,
  TGitHubConnectionConfig,
  TGitHubConnectionInput,
  TValidateGitHubConnectionCredentialsSchema
} from "./providers/github/github-connection-types";
import {
  TGitLabConnection,
  TGitLabConnectionConfig,
  TGitLabConnectionInput,
  TValidateGitLabConnectionCredentialsSchema
} from "./providers/gitlab/gitlab-connection-types";
import {
  TGoDaddyConnection,
  TGoDaddyConnectionConfig,
  TGoDaddyConnectionInput,
  TValidateGoDaddyConnectionCredentialsSchema
} from "./providers/godaddy/godaddy-connection-types";
import {
  THasuraCloudConnection,
  THasuraCloudConnectionConfig,
  THasuraCloudConnectionInput,
  TValidateHasuraCloudConnectionCredentialsSchema
} from "./providers/hasura-cloud/hasura-cloud-connection-types";
import {
  THCVaultConnection,
  THCVaultConnectionConfig,
  THCVaultConnectionInput,
  TValidateHCVaultConnectionCredentialsSchema
} from "./providers/hc-vault/hc-vault-connection-types";
import {
  THerokuConnection,
  THerokuConnectionConfig,
  THerokuConnectionInput,
  TValidateHerokuConnectionCredentialsSchema
} from "./providers/heroku/heroku-connection-types";
import {
  THumanitecConnection,
  THumanitecConnectionConfig,
  THumanitecConnectionInput,
  TValidateHumanitecConnectionCredentialsSchema
} from "./providers/humanitec/humanitec-connection-types";
import {
  TImpervaConnection,
  TImpervaConnectionConfig,
  TImpervaConnectionInput,
  TValidateImpervaConnectionCredentialsSchema
} from "./providers/imperva/imperva-connection-types";
import {
  TIncidentIoConnection,
  TIncidentIoConnectionConfig,
  TIncidentIoConnectionInput,
  TValidateIncidentIoConnectionCredentialsSchema
} from "./providers/incident-io/incident-io-connection-types";
import {
  TJenkinsConnection,
  TJenkinsConnectionConfig,
  TJenkinsConnectionInput,
  TValidateJenkinsConnectionCredentialsSchema
} from "./providers/jenkins/jenkins-connection-types";
import {
  TJiraConnection,
  TJiraConnectionConfig,
  TJiraConnectionInput,
  TValidateJiraConnectionCredentialsSchema
} from "./providers/jira/jira-connection-types";
import {
  TKeeperConnection,
  TKeeperConnectionConfig,
  TKeeperConnectionInput,
  TValidateKeeperConnectionCredentialsSchema
} from "./providers/keeper/keeper-connection-types";
import {
  TKempLoadMasterConnection,
  TKempLoadMasterConnectionConfig,
  TKempLoadMasterConnectionInput,
  TValidateKempLoadMasterConnectionCredentialsSchema
} from "./providers/kemp-loadmaster/kemp-loadmaster-connection-types";
import {
  TKubernetesConnection,
  TKubernetesConnectionConfig,
  TKubernetesConnectionInput,
  TValidateKubernetesConnectionCredentialsSchema
} from "./providers/kubernetes/kubernetes-connection-types";
import {
  TLaravelForgeConnection,
  TLaravelForgeConnectionConfig,
  TLaravelForgeConnectionInput,
  TValidateLaravelForgeConnectionCredentialsSchema
} from "./providers/laravel-forge/laravel-forge-connection-types";
import {
  TLdapConnection,
  TLdapConnectionConfig,
  TLdapConnectionInput,
  TValidateLdapConnectionCredentialsSchema
} from "./providers/ldap/ldap-connection-types";
import {
  TLinearConnection,
  TLinearConnectionConfig,
  TLinearConnectionInput,
  TValidateLinearConnectionCredentialsSchema
} from "./providers/linear/linear-connection-types";
import {
  TLiteLLMConnection,
  TLiteLLMConnectionConfig,
  TLiteLLMConnectionInput,
  TValidateLiteLLMConnectionCredentialsSchema
} from "./providers/litellm/litellm-connection-types";
import {
  TMicrosoftIntuneConnection,
  TMicrosoftIntuneConnectionConfig,
  TMicrosoftIntuneConnectionInput,
  TValidateMicrosoftIntuneConnectionCredentialsSchema
} from "./providers/microsoft-intune/microsoft-intune-connection-types";
import {
  TMongoDBConnection,
  TMongoDBConnectionConfig,
  TMongoDBConnectionInput,
  TValidateMongoDBConnectionCredentialsSchema
} from "./providers/mongodb/mongodb-connection-types";
import {
  TMsSqlConnection,
  TMsSqlConnectionInput,
  TValidateMsSqlConnectionCredentialsSchema
} from "./providers/mssql/mssql-connection-types";
import {
  TMySqlConnection,
  TMySqlConnectionInput,
  TValidateMySqlConnectionCredentialsSchema
} from "./providers/mysql/mysql-connection-types";
import {
  TNetlifyConnection,
  TNetlifyConnectionConfig,
  TNetlifyConnectionInput,
  TValidateNetlifyConnectionCredentialsSchema
} from "./providers/netlify/netlify-connection-types";
import {
  TNetScalerConnection,
  TNetScalerConnectionConfig,
  TNetScalerConnectionInput,
  TValidateNetScalerConnectionCredentialsSchema
} from "./providers/netscaler/netscaler-connection-types";
import {
  TNorthflankConnection,
  TNorthflankConnectionConfig,
  TNorthflankConnectionInput,
  TValidateNorthflankConnectionCredentialsSchema
} from "./providers/northflank/northflank-connection-types";
import {
  TNutanixPrismCentralConnection,
  TNutanixPrismCentralConnectionConfig,
  TNutanixPrismCentralConnectionInput,
  TValidateNutanixPrismCentralConnectionCredentialsSchema
} from "./providers/nutanix-prism-central/nutanix-prism-central-connection-types";
import {
  TOctopusDeployConnection,
  TOctopusDeployConnectionConfig,
  TOctopusDeployConnectionInput,
  TValidateOctopusDeployConnectionCredentialsSchema
} from "./providers/octopus-deploy/octopus-deploy-connection-types";
import {
  TOktaConnection,
  TOktaConnectionConfig,
  TOktaConnectionInput,
  TValidateOktaConnectionCredentialsSchema
} from "./providers/okta/okta-connection-types";
import {
  TOnaConnection,
  TOnaConnectionConfig,
  TOnaConnectionInput,
  TValidateOnaConnectionCredentialsSchema
} from "./providers/ona/ona-connection-types";
import {
  TOpenRouterConnection,
  TOpenRouterConnectionConfig,
  TOpenRouterConnectionInput,
  TValidateOpenRouterConnectionCredentialsSchema
} from "./providers/open-router/open-router-connection-types";
import {
  TOpenAIConnection,
  TOpenAIConnectionConfig,
  TOpenAIConnectionInput,
  TValidateOpenAIConnectionCredentialsSchema
} from "./providers/openai/openai-connection-types";
import {
  TOvhConnection,
  TOvhConnectionConfig,
  TOvhConnectionInput,
  TValidateOvhConnectionCredentialsSchema
} from "./providers/ovh/ovh-connection-types";
import {
  TPaloAltoNetworksConnection,
  TPaloAltoNetworksConnectionConfig,
  TPaloAltoNetworksConnectionInput,
  TValidatePaloAltoNetworksConnectionCredentialsSchema
} from "./providers/palo-alto-networks/palo-alto-networks-connection-types";
import {
  TPortainerConnection,
  TPortainerConnectionConfig,
  TPortainerConnectionInput,
  TValidatePortainerConnectionCredentialsSchema
} from "./providers/portainer/portainer-connection-types";
import {
  TPostgresConnection,
  TPostgresConnectionInput,
  TValidatePostgresConnectionCredentialsSchema
} from "./providers/postgres/postgres-connection-types";
import {
  TPowerDnsConnection,
  TPowerDnsConnectionConfig,
  TPowerDnsConnectionInput,
  TValidatePowerDnsConnectionCredentialsSchema
} from "./providers/powerdns/powerdns-connection-types";
import {
  TQoveryConnection,
  TQoveryConnectionConfig,
  TQoveryConnectionInput,
  TValidateQoveryConnectionCredentialsSchema
} from "./providers/qovery/qovery-connection-types";
import {
  TRailwayConnection,
  TRailwayConnectionConfig,
  TRailwayConnectionInput,
  TValidateRailwayConnectionCredentialsSchema
} from "./providers/railway/railway-connection-types";
import {
  TRedfishConnection,
  TRedfishConnectionConfig,
  TRedfishConnectionInput,
  TValidateRedfishConnectionCredentialsSchema
} from "./providers/redfish/redfish-connection-types";
import {
  TRedisConnection,
  TRedisConnectionConfig,
  TRedisConnectionInput,
  TValidateRedisConnectionCredentialsSchema
} from "./providers/redis/redis-connection-types";
import {
  TRenderConnection,
  TRenderConnectionConfig,
  TRenderConnectionInput,
  TValidateRenderConnectionCredentialsSchema
} from "./providers/render/render-connection-types";
import {
  TRfc2136Connection,
  TRfc2136ConnectionConfig,
  TRfc2136ConnectionInput,
  TValidateRfc2136ConnectionCredentialsSchema
} from "./providers/rfc2136/rfc2136-connection-types";
import {
  TRundeckConnection,
  TRundeckConnectionConfig,
  TRundeckConnectionInput,
  TValidateRundeckConnectionCredentialsSchema
} from "./providers/rundeck/rundeck-connection-types";
import {
  TS3CompatibleConnection,
  TS3CompatibleConnectionConfig,
  TS3CompatibleConnectionInput,
  TValidateS3CompatibleConnectionCredentialsSchema
} from "./providers/s3-compatible/s3-compatible-connection-types";
import {
  TSalesforceConnection,
  TSalesforceConnectionConfig,
  TSalesforceConnectionInput,
  TValidateSalesforceConnectionCredentialsSchema
} from "./providers/salesforce/salesforce-connection-types";
import {
  TSentinelOneConnection,
  TSentinelOneConnectionConfig,
  TSentinelOneConnectionInput,
  TValidateSentinelOneConnectionCredentialsSchema
} from "./providers/sentinelone/sentinelone-connection-types";
import {
  TServiceNowConnection,
  TServiceNowConnectionConfig,
  TServiceNowConnectionInput,
  TValidateServiceNowConnectionCredentialsSchema
} from "./providers/servicenow/servicenow-connection-types";
import { TSqlConnectionConfig } from "./providers/shared-sql/sql-connection-types";
import {
  TSmbConnection,
  TSmbConnectionConfig,
  TSmbConnectionInput,
  TValidateSmbConnectionCredentialsSchema
} from "./providers/smb/smb-connection-types";
import {
  TSnowflakeConnection,
  TSnowflakeConnectionConfig,
  TSnowflakeConnectionInput,
  TValidateSnowflakeConnectionCredentialsSchema
} from "./providers/snowflake/snowflake-connection-types";
import {
  TSpaceliftConnection,
  TSpaceliftConnectionConfig,
  TSpaceliftConnectionInput,
  TValidateSpaceliftConnectionCredentialsSchema
} from "./providers/spacelift/spacelift-connection-types";
import {
  TSshConnection,
  TSshConnectionConfig,
  TSshConnectionInput,
  TValidateSshConnectionCredentialsSchema
} from "./providers/ssh/ssh-connection-types";
import {
  TStripeConnection,
  TStripeConnectionConfig,
  TStripeConnectionInput,
  TValidateStripeConnectionCredentialsSchema
} from "./providers/stripe/stripe-connection-types";
import {
  TSupabaseConnection,
  TSupabaseConnectionConfig,
  TSupabaseConnectionInput,
  TValidateSupabaseConnectionCredentialsSchema
} from "./providers/supabase/supabase-connection-types";
import {
  TTeamCityConnection,
  TTeamCityConnectionConfig,
  TTeamCityConnectionInput,
  TValidateTeamCityConnectionCredentialsSchema
} from "./providers/teamcity/teamcity-connection-types";
import {
  TTerraformCloudConnection,
  TTerraformCloudConnectionConfig,
  TTerraformCloudConnectionInput,
  TValidateTerraformCloudConnectionCredentialsSchema
} from "./providers/terraform-cloud/terraform-cloud-connection-types";
import {
  TTravisCIConnection,
  TTravisCIConnectionConfig,
  TTravisCIConnectionInput,
  TValidateTravisCIConnectionCredentialsSchema
} from "./providers/travis-ci/travis-ci-connection-types";
import {
  TTriggerDevConnection,
  TTriggerDevConnectionConfig,
  TTriggerDevConnectionInput,
  TValidateTriggerDevConnectionCredentialsSchema
} from "./providers/trigger-dev/trigger-dev-connection-types";
import {
  TUltraDNSConnection,
  TUltraDNSConnectionConfig,
  TUltraDNSConnectionInput,
  TValidateUltraDNSConnectionCredentialsSchema
} from "./providers/ultradns/ultradns-connection-types";
import {
  TValidateVenafiTppConnectionCredentialsSchema,
  TVenafiTppConnection,
  TVenafiTppConnectionConfig,
  TVenafiTppConnectionInput
} from "./providers/venafi-tpp/venafi-tpp-connection-types";
import {
  TValidateVenafiConnectionCredentialsSchema,
  TVenafiConnection,
  TVenafiConnectionConfig,
  TVenafiConnectionInput
} from "./providers/venafi/venafi-connection-types";
import {
  TValidateVercelConnectionCredentialsSchema,
  TVercelConnection,
  TVercelConnectionConfig,
  TVercelConnectionInput
} from "./providers/vercel/vercel-connection-types";
import {
  TValidateWindmillConnectionCredentialsSchema,
  TWindmillConnection,
  TWindmillConnectionConfig,
  TWindmillConnectionInput
} from "./providers/windmill/windmill-connection-types";
import {
  TValidateWinRMConnectionCredentialsSchema,
  TWinRMConnection,
  TWinRMConnectionConfig,
  TWinRMConnectionInput
} from "./providers/winrm/winrm-connection-types";
import {
  TValidateZabbixConnectionCredentialsSchema,
  TZabbixConnection,
  TZabbixConnectionConfig,
  TZabbixConnectionInput
} from "./providers/zabbix/zabbix-connection-types";
import {
  TValidateZeroSslConnectionCredentialsSchema,
  TZeroSslConnection,
  TZeroSslConnectionConfig,
  TZeroSslConnectionInput
} from "./providers/zerossl/zerossl-connection-types";

export type TAppConnectionConfiguration = Record<string, unknown> | undefined;

export type TAppConnection = { id: string; configuration?: TAppConnectionConfiguration } & (
  | TAwsConnection
  | TGitHubConnection
  | TGitHubRadarConnection
  | TGcpConnection
  | TAzureKeyVaultConnection
  | TAzureAppConfigurationConnection
  | TAzureDevOpsConnection
  | TAzureADCSConnection
  | TADCSConnection
  | TWinRMConnection
  | TDatabricksConnection
  | THumanitecConnection
  | TTerraformCloudConnection
  | TVercelConnection
  | TPostgresConnection
  | TMsSqlConnection
  | TMySqlConnection
  | TCamundaConnection
  | TAzureClientSecretsConnection
  | TWindmillConnection
  | TAuth0Connection
  | THCVaultConnection
  | TLdapConnection
  | TTeamCityConnection
  | TOCIConnection
  | TOracleDBConnection
  | TOnePassConnection
  | THerokuConnection
  | TRenderConnection
  | TLaravelForgeConnection
  | TFlyioConnection
  | TTriggerDevConnection
  | TGitLabConnection
  | TCloudflareConnection
  | TBitbucketConnection
  | TDNSMadeEasyConnection
  | TUltraDNSConnection
  | TAzureDnsConnection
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
  | TOctopusDeployConnection
  | TSshConnection
  | TDbtConnection
  | TSmbConnection
  | TOpenRouterConnection
  | TOpenAIConnection
  | TCircleCIConnection
  | TCloud66Connection
  | TAzureEntraIdConnection
  | TMicrosoftIntuneConnection
  | TVenafiConnection
  | TVenafiTppConnection
  | TExternalInfisicalConnection
  | TDopplerConnection
  | TNetScalerConnection
  | TPaloAltoNetworksConnection
  | TKempLoadMasterConnection
  | TImpervaConnection
  | TAnthropicConnection
  | TOvhConnection
  | TDevinConnection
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
  | TRundeckConnection
  | TPortainerConnection
  | TJenkinsConnection
  | TCoolifyConnection
  | TBuildkiteConnection
  | THasuraCloudConnection
  | TQoveryConnection
  | TLiteLLMConnection
  | TFireworksConnection
  | TNutanixPrismCentralConnection
  | TPowerDnsConnection
  | TSpaceliftConnection
  | TDaytonaConnection
  | TStripeConnection
  | TKeeperConnection
  | TRedfishConnection
  | TServiceNowConnection
  | TS3CompatibleConnection
  | TAzureBlobStorageConnection
  | TJiraConnection
  | TClickHouseConnection
  | TIncidentIoConnection
  | TSentinelOneConnection
  | TLinearConnection
  | TRfc2136Connection
  | TKubernetesConnection
);

export type TAppConnectionRaw = TAppConnectionRecord;

export type TSqlConnection = TPostgresConnection | TMsSqlConnection | TMySqlConnection | TOracleDBConnection;

export type TAppConnectionInput = { id: string } & (
  | TAwsConnectionInput
  | TGitHubConnectionInput
  | TGitHubRadarConnectionInput
  | TGcpConnectionInput
  | TAzureKeyVaultConnectionInput
  | TAzureAppConfigurationConnectionInput
  | TAzureDevOpsConnectionInput
  | TAzureADCSConnectionInput
  | TADCSConnectionInput
  | TWinRMConnectionInput
  | TDatabricksConnectionInput
  | THumanitecConnectionInput
  | TTerraformCloudConnectionInput
  | TVercelConnectionInput
  | TPostgresConnectionInput
  | TMsSqlConnectionInput
  | TMySqlConnectionInput
  | TCamundaConnectionInput
  | TAzureClientSecretsConnectionInput
  | TWindmillConnectionInput
  | TAuth0ConnectionInput
  | THCVaultConnectionInput
  | TLdapConnectionInput
  | TTeamCityConnectionInput
  | TOCIConnectionInput
  | TOracleDBConnectionInput
  | TOnePassConnectionInput
  | THerokuConnectionInput
  | TRenderConnectionInput
  | TLaravelForgeConnectionInput
  | TFlyioConnectionInput
  | TTriggerDevConnectionInput
  | TGitLabConnectionInput
  | TCloudflareConnectionInput
  | TBitbucketConnectionInput
  | TDNSMadeEasyConnectionInput
  | TUltraDNSConnectionInput
  | TAzureDnsConnectionInput
  | TZabbixConnectionInput
  | TRailwayConnectionInput
  | TChecklyConnectionInput
  | TSupabaseConnectionInput
  | TDigitalOceanConnectionInput
  | TNetlifyConnectionInput
  | TNorthflankConnectionInput
  | TOktaConnectionInput
  | TRedisConnectionInput
  | TMongoDBConnectionInput
  | TChefConnectionInput
  | TOctopusDeployConnectionInput
  | TSshConnectionInput
  | TDbtConnectionInput
  | TSmbConnectionInput
  | TOpenRouterConnectionInput
  | TOpenAIConnectionInput
  | TCircleCIConnectionInput
  | TCloud66ConnectionInput
  | TAzureEntraIdConnectionInput
  | TMicrosoftIntuneConnectionInput
  | TVenafiConnectionInput
  | TVenafiTppConnectionInput
  | TExternalInfisicalConnectionInput
  | TDopplerConnectionInput
  | TNetScalerConnectionInput
  | TPaloAltoNetworksConnectionInput
  | TKempLoadMasterConnectionInput
  | TImpervaConnectionInput
  | TAnthropicConnectionInput
  | TOvhConnectionInput
  | TDevinConnectionInput
  | TOnaConnectionInput
  | TDigiCertConnectionInput
  | TGoDaddyConnectionInput
  | TZeroSslConnectionInput
  | TTravisCIConnectionInput
  | TSalesforceConnectionInput
  | TSnowflakeConnectionInput
  | TDatadogConnectionInput
  | TF5BigIpConnectionInput
  | TConvexConnectionInput
  | TRundeckConnectionInput
  | TPortainerConnectionInput
  | TJenkinsConnectionInput
  | TCoolifyConnectionInput
  | TBuildkiteConnectionInput
  | THasuraCloudConnectionInput
  | TQoveryConnectionInput
  | TLiteLLMConnectionInput
  | TFireworksConnectionInput
  | TNutanixPrismCentralConnectionInput
  | TPowerDnsConnectionInput
  | TSpaceliftConnectionInput
  | TDaytonaConnectionInput
  | TStripeConnectionInput
  | TKeeperConnectionInput
  | TRedfishConnectionInput
  | TServiceNowConnectionInput
  | TS3CompatibleConnectionInput
  | TAzureBlobStorageConnectionInput
  | TJiraConnectionInput
  | TClickHouseConnectionInput
  | TIncidentIoConnectionInput
  | TSentinelOneConnectionInput
  | TLinearConnectionInput
  | TRfc2136ConnectionInput
  | TKubernetesConnectionInput
);

export type TSqlConnectionInput =
  | TPostgresConnectionInput
  | TMsSqlConnectionInput
  | TMySqlConnectionInput
  | TOracleDBConnectionInput;

export type TCreateAppConnectionDTO = Pick<
  TAppConnectionInput,
  | "credentials"
  | "method"
  | "name"
  | "app"
  | "description"
  | "isPlatformManagedCredentials"
  | "gatewayId"
  | "gatewayPoolId"
  | "projectId"
  | "rotation"
  | "isAutoRotationEnabled"
> & {
  configuration?: Record<string, unknown>;
};

export type TUpdateAppConnectionDTO = Partial<
  Omit<TCreateAppConnectionDTO, "method" | "app" | "projectId" | "rotation">
> & {
  connectionId: string;
  rotation?: {
    rotationInterval?: number;
    rotateAtUtc?: { hours: number; minutes: number };
  };
};

export type TGetAppConnectionByNameDTO = {
  connectionName: string;
  projectId?: string;
};

export type TValidateAppConnectionUsageByIdDTO = {
  connectionId: string;
  projectId: string;
};

export type TAppConnectionScope = { projectId: string };

export type TAppConnectionConfig =
  | TAwsConnectionConfig
  | TGitHubConnectionConfig
  | TGitHubRadarConnectionConfig
  | TGcpConnectionConfig
  | TAzureKeyVaultConnectionConfig
  | TAzureAppConfigurationConnectionConfig
  | TAzureDevOpsConnectionConfig
  | TAzureADCSConnectionConfig
  | TADCSConnectionConfig
  | TWinRMConnectionConfig
  | TAzureClientSecretsConnectionConfig
  | TDatabricksConnectionConfig
  | THumanitecConnectionConfig
  | TTerraformCloudConnectionConfig
  | TSqlConnectionConfig
  | TCamundaConnectionConfig
  | TVercelConnectionConfig
  | TWindmillConnectionConfig
  | TAuth0ConnectionConfig
  | THCVaultConnectionConfig
  | TLdapConnectionConfig
  | TTeamCityConnectionConfig
  | TOCIConnectionConfig
  | TOnePassConnectionConfig
  | THerokuConnectionConfig
  | TRenderConnectionConfig
  | TLaravelForgeConnectionConfig
  | TFlyioConnectionConfig
  | TTriggerDevConnectionConfig
  | TGitLabConnectionConfig
  | TCloudflareConnectionConfig
  | TBitbucketConnectionConfig
  | TDNSMadeEasyConnectionConfig
  | TUltraDNSConnectionConfig
  | TAzureDnsConnectionConfig
  | TZabbixConnectionConfig
  | TRailwayConnectionConfig
  | TChecklyConnectionConfig
  | TSupabaseConnectionConfig
  | TDigitalOceanConnectionConfig
  | TNetlifyConnectionConfig
  | TNorthflankConnectionConfig
  | TOktaConnectionConfig
  | TRedisConnectionConfig
  | TMongoDBConnectionConfig
  | TChefConnectionConfig
  | TOctopusDeployConnectionConfig
  | TSshConnectionConfig
  | TDbtConnectionConfig
  | TSmbConnectionConfig
  | TOpenRouterConnectionConfig
  | TOpenAIConnectionConfig
  | TCircleCIConnectionConfig
  | TCloud66ConnectionConfig
  | TAzureEntraIdConnectionConfig
  | TMicrosoftIntuneConnectionConfig
  | TVenafiConnectionConfig
  | TVenafiTppConnectionConfig
  | TExternalInfisicalConnectionConfig
  | TDopplerConnectionConfig
  | TNetScalerConnectionConfig
  | TPaloAltoNetworksConnectionConfig
  | TKempLoadMasterConnectionConfig
  | TImpervaConnectionConfig
  | TAnthropicConnectionConfig
  | TOvhConnectionConfig
  | TDevinConnectionConfig
  | TOnaConnectionConfig
  | TDigiCertConnectionConfig
  | TGoDaddyConnectionConfig
  | TZeroSslConnectionConfig
  | TTravisCIConnectionConfig
  | TSalesforceConnectionConfig
  | TSnowflakeConnectionConfig
  | TDatadogConnectionConfig
  | TF5BigIpConnectionConfig
  | TConvexConnectionConfig
  | TRundeckConnectionConfig
  | TPortainerConnectionConfig
  | TJenkinsConnectionConfig
  | TCoolifyConnectionConfig
  | TBuildkiteConnectionConfig
  | THasuraCloudConnectionConfig
  | TQoveryConnectionConfig
  | TLiteLLMConnectionConfig
  | TFireworksConnectionConfig
  | TNutanixPrismCentralConnectionConfig
  | TPowerDnsConnectionConfig
  | TSpaceliftConnectionConfig
  | TDaytonaConnectionConfig
  | TStripeConnectionConfig
  | TKeeperConnectionConfig
  | TRedfishConnectionConfig
  | TServiceNowConnectionConfig
  | TS3CompatibleConnectionConfig
  | TAzureBlobStorageConnectionConfig
  | TJiraConnectionConfig
  | TClickHouseConnectionConfig
  | TIncidentIoConnectionConfig
  | TSentinelOneConnectionConfig
  | TLinearConnectionConfig
  | TRfc2136ConnectionConfig
  | TKubernetesConnectionConfig;

export type TValidateAppConnectionCredentialsSchema =
  | TValidateAwsConnectionCredentialsSchema
  | TValidateGitHubConnectionCredentialsSchema
  | TValidateGitHubRadarConnectionCredentialsSchema
  | TValidateGcpConnectionCredentialsSchema
  | TValidateAzureKeyVaultConnectionCredentialsSchema
  | TValidateAzureAppConfigurationConnectionCredentialsSchema
  | TValidateAzureClientSecretsConnectionCredentialsSchema
  | TValidateAzureDevOpsConnectionCredentialsSchema
  | TValidateAzureADCSConnectionCredentialsSchema
  | TValidateADCSConnectionCredentialsSchema
  | TValidateWinRMConnectionCredentialsSchema
  | TValidateDatabricksConnectionCredentialsSchema
  | TValidateHumanitecConnectionCredentialsSchema
  | TValidatePostgresConnectionCredentialsSchema
  | TValidateMsSqlConnectionCredentialsSchema
  | TValidateMySqlConnectionCredentialsSchema
  | TValidateCamundaConnectionCredentialsSchema
  | TValidateVercelConnectionCredentialsSchema
  | TValidateTerraformCloudConnectionCredentialsSchema
  | TValidateWindmillConnectionCredentialsSchema
  | TValidateAuth0ConnectionCredentialsSchema
  | TValidateHCVaultConnectionCredentialsSchema
  | TValidateLdapConnectionCredentialsSchema
  | TValidateTeamCityConnectionCredentialsSchema
  | TValidateOCIConnectionCredentialsSchema
  | TValidateOracleDBConnectionCredentialsSchema
  | TValidateOnePassConnectionCredentialsSchema
  | TValidateHerokuConnectionCredentialsSchema
  | TValidateRenderConnectionCredentialsSchema
  | TValidateLaravelForgeConnectionCredentialsSchema
  | TValidateFlyioConnectionCredentialsSchema
  | TValidateTriggerDevConnectionCredentialsSchema
  | TValidateGitLabConnectionCredentialsSchema
  | TValidateCloudflareConnectionCredentialsSchema
  | TValidateBitbucketConnectionCredentialsSchema
  | TValidateDNSMadeEasyConnectionCredentialsSchema
  | TValidateUltraDNSConnectionCredentialsSchema
  | TValidateAzureDnsConnectionCredentialsSchema
  | TValidateZabbixConnectionCredentialsSchema
  | TValidateRailwayConnectionCredentialsSchema
  | TValidateChecklyConnectionCredentialsSchema
  | TValidateSupabaseConnectionCredentialsSchema
  | TValidateDigitalOceanCredentialsSchema
  | TValidateNetlifyConnectionCredentialsSchema
  | TValidateNorthflankConnectionCredentialsSchema
  | TValidateOktaConnectionCredentialsSchema
  | TValidateRedisConnectionCredentialsSchema
  | TValidateMongoDBConnectionCredentialsSchema
  | TValidateChefConnectionCredentialsSchema
  | TValidateOctopusDeployConnectionCredentialsSchema
  | TValidateSshConnectionCredentialsSchema
  | TValidateDbtConnectionCredentialsSchema
  | TValidateSmbConnectionCredentialsSchema
  | TValidateOpenRouterConnectionCredentialsSchema
  | TValidateOpenAIConnectionCredentialsSchema
  | TValidateCircleCIConnectionCredentialsSchema
  | TValidateCloud66ConnectionCredentialsSchema
  | TValidateAzureEntraIdConnectionCredentialsSchema
  | TValidateMicrosoftIntuneConnectionCredentialsSchema
  | TValidateVenafiConnectionCredentialsSchema
  | TValidateVenafiTppConnectionCredentialsSchema
  | TValidateExternalInfisicalConnectionCredentialsSchema
  | TValidateDopplerConnectionCredentialsSchema
  | TValidateNetScalerConnectionCredentialsSchema
  | TValidatePaloAltoNetworksConnectionCredentialsSchema
  | TValidateKempLoadMasterConnectionCredentialsSchema
  | TValidateImpervaConnectionCredentialsSchema
  | TValidateAnthropicConnectionCredentialsSchema
  | TValidateOvhConnectionCredentialsSchema
  | TValidateDevinConnectionCredentialsSchema
  | TValidateOnaConnectionCredentialsSchema
  | TValidateDigiCertConnectionCredentialsSchema
  | TValidateGoDaddyConnectionCredentialsSchema
  | TValidateZeroSslConnectionCredentialsSchema
  | TValidateTravisCIConnectionCredentialsSchema
  | TValidateSalesforceConnectionCredentialsSchema
  | TValidateSnowflakeConnectionCredentialsSchema
  | TValidateDatadogConnectionCredentialsSchema
  | TValidateF5BigIpConnectionCredentialsSchema
  | TValidateConvexConnectionCredentialsSchema
  | TValidateRundeckConnectionCredentialsSchema
  | TValidatePortainerConnectionCredentialsSchema
  | TValidateJenkinsConnectionCredentialsSchema
  | TValidateCoolifyConnectionCredentialsSchema
  | TValidateBuildkiteConnectionCredentialsSchema
  | TValidateHasuraCloudConnectionCredentialsSchema
  | TValidateQoveryConnectionCredentialsSchema
  | TValidateLiteLLMConnectionCredentialsSchema
  | TValidateFireworksConnectionCredentialsSchema
  | TValidateNutanixPrismCentralConnectionCredentialsSchema
  | TValidatePowerDnsConnectionCredentialsSchema
  | TValidateSpaceliftConnectionCredentialsSchema
  | TValidateDaytonaConnectionCredentialsSchema
  | TValidateStripeConnectionCredentialsSchema
  | TValidateKeeperConnectionCredentialsSchema
  | TValidateRedfishConnectionCredentialsSchema
  | TValidateServiceNowConnectionCredentialsSchema
  | TValidateS3CompatibleConnectionCredentialsSchema
  | TValidateAzureBlobStorageConnectionCredentialsSchema
  | TValidateJiraConnectionCredentialsSchema
  | TValidateClickHouseConnectionCredentialsSchema
  | TValidateIncidentIoConnectionCredentialsSchema
  | TValidateSentinelOneConnectionCredentialsSchema
  | TValidateLinearConnectionCredentialsSchema
  | TValidateRfc2136ConnectionCredentialsSchema
  | TValidateKubernetesConnectionCredentialsSchema;

export type TListAwsConnectionKmsKeys = {
  connectionId: string;
  region: AWSRegion;
  destination: SecretSync.AWSParameterStore | SecretSync.AWSSecretsManager;
};

export type TListAwsConnectionIamUsers = {
  connectionId: string;
};

export type TListAwsConnectionLoadBalancers = {
  connectionId: string;
  region: AWSRegion;
};

export type TListAwsConnectionListeners = {
  connectionId: string;
  region: AWSRegion;
  loadBalancerArn: string;
};

export type TAppConnectionCredentialsValidator = (
  appConnection: TAppConnectionConfig,
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >,
  gatewayReadService: Pick<TGatewayReadService, "getGatewayById">
) => Promise<TAppConnection["credentials"]>;

export type TAppConnectionTransitionCredentialsToPlatform = (
  appConnection: TAppConnectionConfig,
  callback: (credentials: TAppConnection["credentials"]) => Promise<TAppConnectionRaw>,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">
) => Promise<TAppConnectionRaw>;

export type TAppConnectionBaseConfig = {
  supportsPlatformManagedCredentials?: boolean;
  supportsCredentialRotation?: boolean;
  supportsGateways?: boolean;
};
