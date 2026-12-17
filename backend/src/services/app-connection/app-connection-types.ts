import { TGatewayConnectionService, TGatewayReadService } from "@app/domains/platform/gateway/ce/module";
import {
  TChefConnection,
  TChefConnectionConfig,
  TChefConnectionInput,
  TValidateChefConnectionCredentialsSchema
} from "@app/ee/services/app-connections/chef";
import {
  TOCIConnection,
  TOCIConnectionConfig,
  TOCIConnectionInput,
  TValidateOCIConnectionCredentialsSchema
} from "@app/ee/services/app-connections/oci";
import {
  TOracleDBConnection,
  TOracleDBConnectionInput,
  TValidateOracleDBConnectionCredentialsSchema
} from "@app/ee/services/app-connections/oracledb";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { TSqlConnectionConfig } from "@app/services/app-connection/shared/sql/sql-connection-types";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";

import {
  TOnePassConnection,
  TOnePassConnectionConfig,
  TOnePassConnectionInput,
  TValidateOnePassConnectionCredentialsSchema
} from "./1password";
import {
  TADCSConnection,
  TADCSConnectionConfig,
  TADCSConnectionInput,
  TValidateADCSConnectionCredentialsSchema
} from "./adcs/adcs-connection-types";
import {
  TAnthropicConnection,
  TAnthropicConnectionConfig,
  TAnthropicConnectionInput,
  TValidateAnthropicConnectionCredentialsSchema
} from "./anthropic";
import { AWSRegion } from "./app-connection-enums";
import {
  TAuth0Connection,
  TAuth0ConnectionConfig,
  TAuth0ConnectionInput,
  TValidateAuth0ConnectionCredentialsSchema
} from "./auth0";
import {
  TAwsConnection,
  TAwsConnectionConfig,
  TAwsConnectionInput,
  TValidateAwsConnectionCredentialsSchema
} from "./aws";
import {
  TAzureADCSConnection,
  TAzureADCSConnectionConfig,
  TAzureADCSConnectionInput,
  TValidateAzureADCSConnectionCredentialsSchema
} from "./azure-adcs/azure-adcs-connection-types";
import {
  TAzureAppConfigurationConnection,
  TAzureAppConfigurationConnectionConfig,
  TAzureAppConfigurationConnectionInput,
  TValidateAzureAppConfigurationConnectionCredentialsSchema
} from "./azure-app-configuration";
import {
  TAzureBlobStorageConnection,
  TAzureBlobStorageConnectionConfig,
  TAzureBlobStorageConnectionInput,
  TValidateAzureBlobStorageConnectionCredentialsSchema
} from "./azure-blob-storage";
import {
  TAzureClientSecretsConnection,
  TAzureClientSecretsConnectionConfig,
  TAzureClientSecretsConnectionInput,
  TValidateAzureClientSecretsConnectionCredentialsSchema
} from "./azure-client-secrets";
import {
  TAzureDevOpsConnection,
  TAzureDevOpsConnectionConfig,
  TAzureDevOpsConnectionInput,
  TValidateAzureDevOpsConnectionCredentialsSchema
} from "./azure-devops/azure-devops-types";
import {
  TAzureDnsConnection,
  TAzureDnsConnectionConfig,
  TAzureDnsConnectionInput,
  TValidateAzureDnsConnectionCredentialsSchema
} from "./azure-dns/azure-dns-connection-types";
import {
  TAzureEntraIdConnection,
  TAzureEntraIdConnectionConfig,
  TAzureEntraIdConnectionInput,
  TValidateAzureEntraIdConnectionCredentialsSchema
} from "./azure-entra-id/azure-entra-id-connection-types";
import {
  TAzureKeyVaultConnection,
  TAzureKeyVaultConnectionConfig,
  TAzureKeyVaultConnectionInput,
  TValidateAzureKeyVaultConnectionCredentialsSchema
} from "./azure-key-vault";
import {
  TBitbucketConnection,
  TBitbucketConnectionConfig,
  TBitbucketConnectionInput,
  TValidateBitbucketConnectionCredentialsSchema
} from "./bitbucket";
import {
  TBuildkiteConnection,
  TBuildkiteConnectionConfig,
  TBuildkiteConnectionInput,
  TValidateBuildkiteConnectionCredentialsSchema
} from "./buildkite";
import {
  TCamundaConnection,
  TCamundaConnectionConfig,
  TCamundaConnectionInput,
  TValidateCamundaConnectionCredentialsSchema
} from "./camunda";
import {
  TChecklyConnection,
  TChecklyConnectionConfig,
  TChecklyConnectionInput,
  TValidateChecklyConnectionCredentialsSchema
} from "./checkly";
import {
  TCircleCIConnection,
  TCircleCIConnectionConfig,
  TCircleCIConnectionInput,
  TValidateCircleCIConnectionCredentialsSchema
} from "./circleci";
import {
  TClickHouseConnection,
  TClickHouseConnectionConfig,
  TClickHouseConnectionInput,
  TValidateClickHouseConnectionCredentialsSchema
} from "./clickhouse";
import {
  TCloud66Connection,
  TCloud66ConnectionConfig,
  TCloud66ConnectionInput,
  TValidateCloud66ConnectionCredentialsSchema
} from "./cloud-66";
import {
  TCloudflareConnection,
  TCloudflareConnectionConfig,
  TCloudflareConnectionInput,
  TValidateCloudflareConnectionCredentialsSchema
} from "./cloudflare/cloudflare-connection-types";
import {
  TConvexConnection,
  TConvexConnectionConfig,
  TConvexConnectionInput,
  TValidateConvexConnectionCredentialsSchema
} from "./convex";
import {
  TCoolifyConnection,
  TCoolifyConnectionConfig,
  TCoolifyConnectionInput,
  TValidateCoolifyConnectionCredentialsSchema
} from "./coolify";
import {
  TDatabricksConnection,
  TDatabricksConnectionConfig,
  TDatabricksConnectionInput,
  TValidateDatabricksConnectionCredentialsSchema
} from "./databricks";
import {
  TDatadogConnection,
  TDatadogConnectionConfig,
  TDatadogConnectionInput,
  TValidateDatadogConnectionCredentialsSchema
} from "./datadog";
import {
  TDaytonaConnection,
  TDaytonaConnectionConfig,
  TDaytonaConnectionInput,
  TValidateDaytonaConnectionCredentialsSchema
} from "./daytona";
import {
  TDbtConnection,
  TDbtConnectionConfig,
  TDbtConnectionInput,
  TValidateDbtConnectionCredentialsSchema
} from "./dbt";
import {
  TDenoDeployConnection,
  TDenoDeployConnectionConfig,
  TDenoDeployConnectionInput,
  TValidateDenoDeployConnectionCredentialsSchema
} from "./deno-deploy";
import {
  TDevinConnection,
  TDevinConnectionConfig,
  TDevinConnectionInput,
  TValidateDevinConnectionCredentialsSchema
} from "./devin";
import {
  TDigiCertConnection,
  TDigiCertConnectionConfig,
  TDigiCertConnectionInput,
  TValidateDigiCertConnectionCredentialsSchema
} from "./digicert";
import {
  TDigitalOceanConnection,
  TDigitalOceanConnectionConfig,
  TDigitalOceanConnectionInput,
  TValidateDigitalOceanCredentialsSchema
} from "./digital-ocean";
import {
  TDNSMadeEasyConnection,
  TDNSMadeEasyConnectionConfig,
  TDNSMadeEasyConnectionInput,
  TValidateDNSMadeEasyConnectionCredentialsSchema
} from "./dns-made-easy/dns-made-easy-connection-types";
import {
  TDopplerConnection,
  TDopplerConnectionConfig,
  TDopplerConnectionInput,
  TValidateDopplerConnectionCredentialsSchema
} from "./doppler/doppler-connection-types";
import {
  TExternalInfisicalConnection,
  TExternalInfisicalConnectionConfig,
  TExternalInfisicalConnectionInput,
  TValidateExternalInfisicalConnectionCredentialsSchema
} from "./external-infisical";
import {
  TF5BigIpConnection,
  TF5BigIpConnectionConfig,
  TF5BigIpConnectionInput,
  TValidateF5BigIpConnectionCredentialsSchema
} from "./f5-big-ip";
import {
  TFireworksConnection,
  TFireworksConnectionConfig,
  TFireworksConnectionInput,
  TValidateFireworksConnectionCredentialsSchema
} from "./fireworks";
import {
  TFlyioConnection,
  TFlyioConnectionConfig,
  TFlyioConnectionInput,
  TValidateFlyioConnectionCredentialsSchema
} from "./flyio";
import {
  TGcpConnection,
  TGcpConnectionConfig,
  TGcpConnectionInput,
  TValidateGcpConnectionCredentialsSchema
} from "./gcp";
import {
  TGitHubConnection,
  TGitHubConnectionConfig,
  TGitHubConnectionInput,
  TValidateGitHubConnectionCredentialsSchema
} from "./github";
import {
  TGitHubIacConnection,
  TGitHubIacConnectionConfig,
  TGitHubIacConnectionInput,
  TValidateGitHubIacConnectionCredentialsSchema
} from "./github-iac";
import {
  TGitHubRadarConnection,
  TGitHubRadarConnectionConfig,
  TGitHubRadarConnectionInput,
  TValidateGitHubRadarConnectionCredentialsSchema
} from "./github-radar";
import {
  TGitLabConnection,
  TGitLabConnectionConfig,
  TGitLabConnectionInput,
  TValidateGitLabConnectionCredentialsSchema
} from "./gitlab";
import {
  TGoDaddyConnection,
  TGoDaddyConnectionConfig,
  TGoDaddyConnectionInput,
  TValidateGoDaddyConnectionCredentialsSchema
} from "./godaddy";
import {
  THasuraCloudConnection,
  THasuraCloudConnectionConfig,
  THasuraCloudConnectionInput,
  TValidateHasuraCloudConnectionCredentialsSchema
} from "./hasura-cloud";
import {
  THCVaultConnection,
  THCVaultConnectionConfig,
  THCVaultConnectionInput,
  TValidateHCVaultConnectionCredentialsSchema
} from "./hc-vault";
import {
  THerokuConnection,
  THerokuConnectionConfig,
  THerokuConnectionInput,
  TValidateHerokuConnectionCredentialsSchema
} from "./heroku";
import {
  THumanitecConnection,
  THumanitecConnectionConfig,
  THumanitecConnectionInput,
  TValidateHumanitecConnectionCredentialsSchema
} from "./humanitec";
import {
  TImpervaConnection,
  TImpervaConnectionConfig,
  TImpervaConnectionInput,
  TValidateImpervaConnectionCredentialsSchema
} from "./imperva";
import {
  TIncidentIoConnection,
  TIncidentIoConnectionConfig,
  TIncidentIoConnectionInput,
  TValidateIncidentIoConnectionCredentialsSchema
} from "./incident-io";
import {
  TJenkinsConnection,
  TJenkinsConnectionConfig,
  TJenkinsConnectionInput,
  TValidateJenkinsConnectionCredentialsSchema
} from "./jenkins";
import {
  TJiraConnection,
  TJiraConnectionConfig,
  TJiraConnectionInput,
  TValidateJiraConnectionCredentialsSchema
} from "./jira";
import {
  TKeeperConnection,
  TKeeperConnectionConfig,
  TKeeperConnectionInput,
  TValidateKeeperConnectionCredentialsSchema
} from "./keeper";
import {
  TKempLoadMasterConnection,
  TKempLoadMasterConnectionConfig,
  TKempLoadMasterConnectionInput,
  TValidateKempLoadMasterConnectionCredentialsSchema
} from "./kemp-loadmaster";
import {
  TKubernetesConnection,
  TKubernetesConnectionConfig,
  TKubernetesConnectionInput,
  TValidateKubernetesConnectionCredentialsSchema
} from "./kubernetes";
import {
  TLaravelForgeConnection,
  TLaravelForgeConnectionConfig,
  TLaravelForgeConnectionInput,
  TValidateLaravelForgeConnectionCredentialsSchema
} from "./laravel-forge";
import {
  TLdapConnection,
  TLdapConnectionConfig,
  TLdapConnectionInput,
  TValidateLdapConnectionCredentialsSchema
} from "./ldap";
import {
  TLinearConnection,
  TLinearConnectionConfig,
  TLinearConnectionInput,
  TValidateLinearConnectionCredentialsSchema
} from "./linear";
import {
  TLiteLLMConnection,
  TLiteLLMConnectionConfig,
  TLiteLLMConnectionInput,
  TValidateLiteLLMConnectionCredentialsSchema
} from "./litellm";
import {
  TMicrosoftIntuneConnection,
  TMicrosoftIntuneConnectionConfig,
  TMicrosoftIntuneConnectionInput,
  TValidateMicrosoftIntuneConnectionCredentialsSchema
} from "./microsoft-intune/microsoft-intune-connection-types";
import {
  TMongoDBConnection,
  TMongoDBConnectionConfig,
  TMongoDBConnectionInput,
  TValidateMongoDBConnectionCredentialsSchema
} from "./mongodb";
import { TMsSqlConnection, TMsSqlConnectionInput, TValidateMsSqlConnectionCredentialsSchema } from "./mssql";
import { TMySqlConnection, TMySqlConnectionInput, TValidateMySqlConnectionCredentialsSchema } from "./mysql";
import {
  TNetlifyConnection,
  TNetlifyConnectionConfig,
  TNetlifyConnectionInput,
  TValidateNetlifyConnectionCredentialsSchema
} from "./netlify";
import {
  TNetScalerConnection,
  TNetScalerConnectionConfig,
  TNetScalerConnectionInput,
  TValidateNetScalerConnectionCredentialsSchema
} from "./netscaler";
import {
  TNorthflankConnection,
  TNorthflankConnectionConfig,
  TNorthflankConnectionInput,
  TValidateNorthflankConnectionCredentialsSchema
} from "./northflank";
import {
  TNutanixPrismCentralConnection,
  TNutanixPrismCentralConnectionConfig,
  TNutanixPrismCentralConnectionInput,
  TValidateNutanixPrismCentralConnectionCredentialsSchema
} from "./nutanix-prism-central";
import {
  TOctopusDeployConnection,
  TOctopusDeployConnectionConfig,
  TOctopusDeployConnectionInput,
  TValidateOctopusDeployConnectionCredentialsSchema
} from "./octopus-deploy";
import {
  TOktaConnection,
  TOktaConnectionConfig,
  TOktaConnectionInput,
  TValidateOktaConnectionCredentialsSchema
} from "./okta";
import {
  TOnaConnection,
  TOnaConnectionConfig,
  TOnaConnectionInput,
  TValidateOnaConnectionCredentialsSchema
} from "./ona";
import {
  TOpenRouterConnection,
  TOpenRouterConnectionConfig,
  TOpenRouterConnectionInput,
  TValidateOpenRouterConnectionCredentialsSchema
} from "./open-router";
import {
  TOpenAIConnection,
  TOpenAIConnectionConfig,
  TOpenAIConnectionInput,
  TValidateOpenAIConnectionCredentialsSchema
} from "./openai";
import {
  TOvhConnection,
  TOvhConnectionConfig,
  TOvhConnectionInput,
  TValidateOvhConnectionCredentialsSchema
} from "./ovh";
import {
  TPaloAltoNetworksConnection,
  TPaloAltoNetworksConnectionConfig,
  TPaloAltoNetworksConnectionInput,
  TValidatePaloAltoNetworksConnectionCredentialsSchema
} from "./palo-alto-networks";
import {
  TPortainerConnection,
  TPortainerConnectionConfig,
  TPortainerConnectionInput,
  TValidatePortainerConnectionCredentialsSchema
} from "./portainer";
import {
  TPostgresConnection,
  TPostgresConnectionInput,
  TValidatePostgresConnectionCredentialsSchema
} from "./postgres";
import {
  TPowerDnsConnection,
  TPowerDnsConnectionConfig,
  TPowerDnsConnectionInput,
  TValidatePowerDnsConnectionCredentialsSchema
} from "./powerdns";
import {
  TQoveryConnection,
  TQoveryConnectionConfig,
  TQoveryConnectionInput,
  TValidateQoveryConnectionCredentialsSchema
} from "./qovery";
import {
  TRailwayConnection,
  TRailwayConnectionConfig,
  TRailwayConnectionInput,
  TValidateRailwayConnectionCredentialsSchema
} from "./railway";
import {
  TRedfishConnection,
  TRedfishConnectionConfig,
  TRedfishConnectionInput,
  TValidateRedfishConnectionCredentialsSchema
} from "./redfish";
import {
  TRedisConnection,
  TRedisConnectionConfig,
  TRedisConnectionInput,
  TValidateRedisConnectionCredentialsSchema
} from "./redis";
import {
  TRenderConnection,
  TRenderConnectionConfig,
  TRenderConnectionInput,
  TValidateRenderConnectionCredentialsSchema
} from "./render/render-connection-types";
import {
  TRfc2136Connection,
  TRfc2136ConnectionConfig,
  TRfc2136ConnectionInput,
  TValidateRfc2136ConnectionCredentialsSchema
} from "./rfc2136";
import {
  TRundeckConnection,
  TRundeckConnectionConfig,
  TRundeckConnectionInput,
  TValidateRundeckConnectionCredentialsSchema
} from "./rundeck";
import {
  TS3CompatibleConnection,
  TS3CompatibleConnectionConfig,
  TS3CompatibleConnectionInput,
  TValidateS3CompatibleConnectionCredentialsSchema
} from "./s3-compatible";
import {
  TSalesforceConnection,
  TSalesforceConnectionConfig,
  TSalesforceConnectionInput,
  TValidateSalesforceConnectionCredentialsSchema
} from "./salesforce";
import {
  TSentinelOneConnection,
  TSentinelOneConnectionConfig,
  TSentinelOneConnectionInput,
  TValidateSentinelOneConnectionCredentialsSchema
} from "./sentinelone";
import {
  TServiceNowConnection,
  TServiceNowConnectionConfig,
  TServiceNowConnectionInput,
  TValidateServiceNowConnectionCredentialsSchema
} from "./servicenow";
import {
  TSmbConnection,
  TSmbConnectionConfig,
  TSmbConnectionInput,
  TValidateSmbConnectionCredentialsSchema
} from "./smb";
import {
  TSnowflakeConnection,
  TSnowflakeConnectionConfig,
  TSnowflakeConnectionInput,
  TValidateSnowflakeConnectionCredentialsSchema
} from "./snowflake";
import {
  TSpaceliftConnection,
  TSpaceliftConnectionConfig,
  TSpaceliftConnectionInput,
  TValidateSpaceliftConnectionCredentialsSchema
} from "./spacelift";
import {
  TSshConnection,
  TSshConnectionConfig,
  TSshConnectionInput,
  TValidateSshConnectionCredentialsSchema
} from "./ssh";
import {
  TStripeConnection,
  TStripeConnectionConfig,
  TStripeConnectionInput,
  TValidateStripeConnectionCredentialsSchema
} from "./stripe";
import {
  TSupabaseConnection,
  TSupabaseConnectionConfig,
  TSupabaseConnectionInput,
  TValidateSupabaseConnectionCredentialsSchema
} from "./supabase";
import {
  TTeamCityConnection,
  TTeamCityConnectionConfig,
  TTeamCityConnectionInput,
  TValidateTeamCityConnectionCredentialsSchema
} from "./teamcity";
import {
  TTerraformCloudConnection,
  TTerraformCloudConnectionConfig,
  TTerraformCloudConnectionInput,
  TValidateTerraformCloudConnectionCredentialsSchema
} from "./terraform-cloud";
import {
  TTravisCIConnection,
  TTravisCIConnectionConfig,
  TTravisCIConnectionInput,
  TValidateTravisCIConnectionCredentialsSchema
} from "./travis-ci";
import {
  TTriggerDevConnection,
  TTriggerDevConnectionConfig,
  TTriggerDevConnectionInput,
  TValidateTriggerDevConnectionCredentialsSchema
} from "./trigger-dev";
import {
  TUltraDNSConnection,
  TUltraDNSConnectionConfig,
  TUltraDNSConnectionInput,
  TValidateUltraDNSConnectionCredentialsSchema
} from "./ultradns/ultradns-connection-types";
import {
  TValidateVenafiConnectionCredentialsSchema,
  TVenafiConnection,
  TVenafiConnectionConfig,
  TVenafiConnectionInput
} from "./venafi";
import {
  TValidateVenafiTppConnectionCredentialsSchema,
  TVenafiTppConnection,
  TVenafiTppConnectionConfig,
  TVenafiTppConnectionInput
} from "./venafi-tpp";
import {
  TValidateVercelConnectionCredentialsSchema,
  TVercelConnection,
  TVercelConnectionConfig,
  TVercelConnectionInput
} from "./vercel";
import {
  TValidateWindmillConnectionCredentialsSchema,
  TWindmillConnection,
  TWindmillConnectionConfig,
  TWindmillConnectionInput
} from "./windmill";
import {
  TValidateWinRMConnectionCredentialsSchema,
  TWinRMConnection,
  TWinRMConnectionConfig,
  TWinRMConnectionInput
} from "./winrm/winrm-connection-types";
import {
  TValidateZabbixConnectionCredentialsSchema,
  TZabbixConnection,
  TZabbixConnectionConfig,
  TZabbixConnectionInput
} from "./zabbix";
import {
  TValidateZeroSslConnectionCredentialsSchema,
  TZeroSslConnection,
  TZeroSslConnectionConfig,
  TZeroSslConnectionInput
} from "./zerossl";

export type TAppConnectionConfiguration = Record<string, unknown> | undefined;

export type TAppConnection = { id: string; configuration?: TAppConnectionConfiguration } & (
  | TAwsConnection
  | TGitHubConnection
  | TGitHubRadarConnection
  | TGitHubIacConnection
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
  | TSentinelOneConnection
  | TLinearConnection
  | TRfc2136Connection
  | TKubernetesConnection
);

export type TAppConnectionRaw = NonNullable<Awaited<ReturnType<TAppConnectionDALFactory["findById"]>>>;

export type TAppConnectionRawWithMetadata = Awaited<
  ReturnType<TAppConnectionDALFactory["findWithProjectDetails"]>
>[number];

export type TSqlConnection = TPostgresConnection | TMsSqlConnection | TMySqlConnection | TOracleDBConnection;

export type TAppConnectionInput = { id: string } & (
  | TAwsConnectionInput
  | TGitHubConnectionInput
  | TGitHubRadarConnectionInput
  | TGitHubIacConnectionInput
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
  | TDenoDeployConnectionInput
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
  | TGitHubIacConnectionConfig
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
  | TDenoDeployConnectionConfig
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
  | TValidateGitHubIacConnectionCredentialsSchema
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
  | TValidateDenoDeployConnectionCredentialsSchema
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
