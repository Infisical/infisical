import { z } from "zod";

import { ProjectType } from "@app/db/schemas";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags } from "@app/lib/api-docs/tags";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import {
  ChefConnectionListItemSchema,
  SanitizedChefConnectionSchema
} from "../../ee/models/providers/chef/chef-connection-schemas";
import {
  OCIConnectionListItemSchema,
  SanitizedOCIConnectionSchema
} from "../../ee/models/providers/oci/oci-connection-schemas";
import {
  OracleDBConnectionListItemSchema,
  SanitizedOracleDBConnectionSchema
} from "../../ee/models/providers/oracledb/oracledb-connection-schemas";
import { AppConnections } from "../models/app-connection-api-docs";
import {
  OnePassConnectionListItemSchema,
  SanitizedOnePassConnectionSchema
} from "../models/providers/1password/1password-connection-schemas";
import {
  ADCSConnectionListItemSchema,
  SanitizedADCSConnectionSchema
} from "../models/providers/adcs/adcs-connection-schemas";
import {
  AnthropicConnectionListItemSchema,
  SanitizedAnthropicConnectionSchema
} from "../models/providers/anthropic/anthropic-connection-schemas";
import {
  Auth0ConnectionListItemSchema,
  SanitizedAuth0ConnectionSchema
} from "../models/providers/auth0/auth0-connection-schemas";
import {
  AwsConnectionListItemSchema,
  SanitizedAwsConnectionSchema
} from "../models/providers/aws/aws-connection-schemas";
import {
  AzureADCSConnectionListItemSchema,
  SanitizedAzureADCSConnectionSchema
} from "../models/providers/azure-adcs/azure-adcs-connection-schemas";
import {
  AzureAppConfigurationConnectionListItemSchema,
  SanitizedAzureAppConfigurationConnectionSchema
} from "../models/providers/azure-app-configuration/azure-app-configuration-connection-schemas";
import {
  AzureBlobStorageConnectionListItemSchema,
  SanitizedAzureBlobStorageConnectionSchema
} from "../models/providers/azure-blob-storage/azure-blob-storage-connection-schemas";
import {
  AzureClientSecretsConnectionListItemSchema,
  SanitizedAzureClientSecretsConnectionSchema
} from "../models/providers/azure-client-secrets/azure-client-secrets-connection-schemas";
import {
  AzureDevOpsConnectionListItemSchema,
  SanitizedAzureDevOpsConnectionSchema
} from "../models/providers/azure-devops/azure-devops-schemas";
import {
  AzureDnsConnectionListItemSchema,
  SanitizedAzureDnsConnectionSchema
} from "../models/providers/azure-dns/azure-dns-connection-schema";
import {
  AzureEntraIdConnectionListItemSchema,
  SanitizedAzureEntraIdConnectionSchema
} from "../models/providers/azure-entra-id/azure-entra-id-connection-schemas";
import {
  AzureKeyVaultConnectionListItemSchema,
  SanitizedAzureKeyVaultConnectionSchema
} from "../models/providers/azure-key-vault/azure-key-vault-connection-schemas";
import {
  BitbucketConnectionListItemSchema,
  SanitizedBitbucketConnectionSchema
} from "../models/providers/bitbucket/bitbucket-connection-schemas";
import {
  BuildkiteConnectionListItemSchema,
  SanitizedBuildkiteConnectionSchema
} from "../models/providers/buildkite/buildkite-connection-schemas";
import {
  CamundaConnectionListItemSchema,
  SanitizedCamundaConnectionSchema
} from "../models/providers/camunda/camunda-connection-schema";
import {
  ChecklyConnectionListItemSchema,
  SanitizedChecklyConnectionSchema
} from "../models/providers/checkly/checkly-connection-schemas";
import {
  CircleCIConnectionListItemSchema,
  SanitizedCircleCIConnectionSchema
} from "../models/providers/circleci/circleci-connection-schemas";
import {
  ClickHouseConnectionListItemSchema,
  SanitizedClickHouseConnectionSchema
} from "../models/providers/clickhouse/clickhouse-connection-schemas";
import {
  Cloud66ConnectionListItemSchema,
  SanitizedCloud66ConnectionSchema
} from "../models/providers/cloud-66/cloud-66-connection-schemas";
import {
  CloudflareConnectionListItemSchema,
  SanitizedCloudflareConnectionSchema
} from "../models/providers/cloudflare/cloudflare-connection-schema";
import {
  ConvexConnectionListItemSchema,
  SanitizedConvexConnectionSchema
} from "../models/providers/convex/convex-connection-schemas";
import {
  CoolifyConnectionListItemSchema,
  SanitizedCoolifyConnectionSchema
} from "../models/providers/coolify/coolify-connection-schemas";
import {
  DatabricksConnectionListItemSchema,
  SanitizedDatabricksConnectionSchema
} from "../models/providers/databricks/databricks-connection-schemas";
import {
  DatadogConnectionListItemSchema,
  SanitizedDatadogConnectionSchema
} from "../models/providers/datadog/datadog-connection-schemas";
import {
  DaytonaConnectionListItemSchema,
  SanitizedDaytonaConnectionSchema
} from "../models/providers/daytona/daytona-connection-schemas";
import {
  DbtConnectionListItemSchema,
  SanitizedDbtConnectionSchema
} from "../models/providers/dbt/dbt-connection-schemas";
import {
  DevinConnectionListItemSchema,
  SanitizedDevinConnectionSchema
} from "../models/providers/devin/devin-connection-schemas";
import {
  DigiCertConnectionListItemSchema,
  SanitizedDigiCertConnectionSchema
} from "../models/providers/digicert/digicert-connection-schemas";
import {
  DigitalOceanConnectionListItemSchema,
  SanitizedDigitalOceanConnectionSchema
} from "../models/providers/digital-ocean/digital-ocean-connection-schemas";
import {
  DNSMadeEasyConnectionListItemSchema,
  SanitizedDNSMadeEasyConnectionSchema
} from "../models/providers/dns-made-easy/dns-made-easy-connection-schema";
import {
  DopplerConnectionListItemSchema,
  SanitizedDopplerConnectionSchema
} from "../models/providers/doppler/doppler-connection-schema";
import {
  ExternalInfisicalConnectionListItemSchema,
  SanitizedExternalInfisicalConnectionSchema
} from "../models/providers/external-infisical/external-infisical-connection-schemas";
import {
  F5BigIpConnectionListItemSchema,
  SanitizedF5BigIpConnectionSchema
} from "../models/providers/f5-big-ip/f5-big-ip-connection-schemas";
import {
  FireworksConnectionListItemSchema,
  SanitizedFireworksConnectionSchema
} from "../models/providers/fireworks/fireworks-connection-schemas";
import {
  FlyioConnectionListItemSchema,
  SanitizedFlyioConnectionSchema
} from "../models/providers/flyio/flyio-connection-schemas";
import {
  GcpConnectionListItemSchema,
  SanitizedGcpConnectionSchema
} from "../models/providers/gcp/gcp-connection-schemas";
import {
  GitHubRadarConnectionListItemSchema,
  SanitizedGitHubRadarConnectionSchema
} from "../models/providers/github-radar/github-radar-connection-schemas";
import {
  GitHubConnectionListItemSchema,
  SanitizedGitHubConnectionSchema
} from "../models/providers/github/github-connection-schemas";
import {
  GitLabConnectionListItemSchema,
  SanitizedGitLabConnectionSchema
} from "../models/providers/gitlab/gitlab-connection-schemas";
import {
  GoDaddyConnectionListItemSchema,
  SanitizedGoDaddyConnectionSchema
} from "../models/providers/godaddy/godaddy-connection-schemas";
import {
  HasuraCloudConnectionListItemSchema,
  SanitizedHasuraCloudConnectionSchema
} from "../models/providers/hasura-cloud/hasura-cloud-connection-schemas";
import {
  HCVaultConnectionListItemSchema,
  SanitizedHCVaultConnectionSchema
} from "../models/providers/hc-vault/hc-vault-connection-schemas";
import {
  HerokuConnectionListItemSchema,
  SanitizedHerokuConnectionSchema
} from "../models/providers/heroku/heroku-connection-schemas";
import {
  HumanitecConnectionListItemSchema,
  SanitizedHumanitecConnectionSchema
} from "../models/providers/humanitec/humanitec-connection-schemas";
import {
  ImpervaConnectionListItemSchema,
  SanitizedImpervaConnectionSchema
} from "../models/providers/imperva/imperva-connection-schemas";
import {
  IncidentIoConnectionListItemSchema,
  SanitizedIncidentIoConnectionSchema
} from "../models/providers/incident-io/incident-io-connection-schemas";
import {
  JenkinsConnectionListItemSchema,
  SanitizedJenkinsConnectionSchema
} from "../models/providers/jenkins/jenkins-connection-schemas";
import {
  JiraConnectionListItemSchema,
  SanitizedJiraConnectionSchema
} from "../models/providers/jira/jira-connection-schemas";
import {
  KeeperConnectionListItemSchema,
  SanitizedKeeperConnectionSchema
} from "../models/providers/keeper/keeper-connection-schemas";
import {
  KempLoadMasterConnectionListItemSchema,
  SanitizedKempLoadMasterConnectionSchema
} from "../models/providers/kemp-loadmaster/kemp-loadmaster-connection-schemas";
import {
  KubernetesConnectionListItemSchema,
  SanitizedKubernetesConnectionSchema
} from "../models/providers/kubernetes/kubernetes-connection-schemas";
import {
  LaravelForgeConnectionListItemSchema,
  SanitizedLaravelForgeConnectionSchema
} from "../models/providers/laravel-forge/laravel-forge-connection-schemas";
import {
  LdapConnectionListItemSchema,
  SanitizedLdapConnectionSchema
} from "../models/providers/ldap/ldap-connection-schemas";
import {
  LinearConnectionListItemSchema,
  SanitizedLinearConnectionSchema
} from "../models/providers/linear/linear-connection-schemas";
import {
  LiteLLMConnectionListItemSchema,
  SanitizedLiteLLMConnectionSchema
} from "../models/providers/litellm/litellm-connection-schemas";
import {
  MicrosoftIntuneConnectionListItemSchema,
  SanitizedMicrosoftIntuneConnectionSchema
} from "../models/providers/microsoft-intune/microsoft-intune-connection-schemas";
import {
  MongoDBConnectionListItemSchema,
  SanitizedMongoDBConnectionSchema
} from "../models/providers/mongodb/mongodb-connection-schemas";
import {
  MsSqlConnectionListItemSchema,
  SanitizedMsSqlConnectionSchema
} from "../models/providers/mssql/mssql-connection-schemas";
import {
  MySqlConnectionListItemSchema,
  SanitizedMySqlConnectionSchema
} from "../models/providers/mysql/mysql-connection-schemas";
import {
  NetlifyConnectionListItemSchema,
  SanitizedNetlifyConnectionSchema
} from "../models/providers/netlify/netlify-connection-schemas";
import {
  NetScalerConnectionListItemSchema,
  SanitizedNetScalerConnectionSchema
} from "../models/providers/netscaler/netscaler-connection-schemas";
import {
  NorthflankConnectionListItemSchema,
  SanitizedNorthflankConnectionSchema
} from "../models/providers/northflank/northflank-connection-schemas";
import {
  NutanixPrismCentralConnectionListItemSchema,
  SanitizedNutanixPrismCentralConnectionSchema
} from "../models/providers/nutanix-prism-central/nutanix-prism-central-connection-schemas";
import {
  OctopusDeployConnectionListItemSchema,
  SanitizedOctopusDeployConnectionSchema
} from "../models/providers/octopus-deploy/octopus-deploy-connection-schemas";
import {
  OktaConnectionListItemSchema,
  SanitizedOktaConnectionSchema
} from "../models/providers/okta/okta-connection-schemas";
import {
  OnaConnectionListItemSchema,
  SanitizedOnaConnectionSchema
} from "../models/providers/ona/ona-connection-schemas";
import {
  OpenRouterConnectionListItemSchema,
  SanitizedOpenRouterConnectionSchema
} from "../models/providers/open-router/open-router-connection-schemas";
import {
  OpenAIConnectionListItemSchema,
  SanitizedOpenAIConnectionSchema
} from "../models/providers/openai/openai-connection-schemas";
import {
  OvhConnectionListItemSchema,
  SanitizedOvhConnectionSchema
} from "../models/providers/ovh/ovh-connection-schemas";
import {
  PaloAltoNetworksConnectionListItemSchema,
  SanitizedPaloAltoNetworksConnectionSchema
} from "../models/providers/palo-alto-networks/palo-alto-networks-connection-schemas";
import {
  PortainerConnectionListItemSchema,
  SanitizedPortainerConnectionSchema
} from "../models/providers/portainer/portainer-connection-schemas";
import {
  PostgresConnectionListItemSchema,
  SanitizedPostgresConnectionSchema
} from "../models/providers/postgres/postgres-connection-schemas";
import {
  PowerDnsConnectionListItemSchema,
  SanitizedPowerDnsConnectionSchema
} from "../models/providers/powerdns/powerdns-connection-schemas";
import {
  QoveryConnectionListItemSchema,
  SanitizedQoveryConnectionSchema
} from "../models/providers/qovery/qovery-connection-schemas";
import {
  RailwayConnectionListItemSchema,
  SanitizedRailwayConnectionSchema
} from "../models/providers/railway/railway-connection-schemas";
import {
  RedfishConnectionListItemSchema,
  SanitizedRedfishConnectionSchema
} from "../models/providers/redfish/redfish-connection-schemas";
import {
  RedisConnectionListItemSchema,
  SanitizedRedisConnectionSchema
} from "../models/providers/redis/redis-connection-schemas";
import {
  RenderConnectionListItemSchema,
  SanitizedRenderConnectionSchema
} from "../models/providers/render/render-connection-schema";
import {
  Rfc2136ConnectionListItemSchema,
  SanitizedRfc2136ConnectionSchema
} from "../models/providers/rfc2136/rfc2136-connection-schemas";
import {
  RundeckConnectionListItemSchema,
  SanitizedRundeckConnectionSchema
} from "../models/providers/rundeck/rundeck-connection-schemas";
import {
  S3CompatibleConnectionListItemSchema,
  SanitizedS3CompatibleConnectionSchema
} from "../models/providers/s3-compatible/s3-compatible-connection-schemas";
import {
  SalesforceConnectionListItemSchema,
  SanitizedSalesforceConnectionSchema
} from "../models/providers/salesforce/salesforce-connection-schemas";
import {
  SentinelOneConnectionListItemSchema,
  SanitizedSentinelOneConnectionSchema
} from "../models/providers/sentinelone/sentinelone-connection-schemas";
import {
  SanitizedServiceNowConnectionSchema,
  ServiceNowConnectionListItemSchema
} from "../models/providers/servicenow/servicenow-connection-schemas";
import {
  SanitizedSmbConnectionSchema,
  SmbConnectionListItemSchema
} from "../models/providers/smb/smb-connection-schemas";
import {
  SanitizedSnowflakeConnectionSchema,
  SnowflakeConnectionListItemSchema
} from "../models/providers/snowflake/snowflake-connection-schemas";
import {
  SanitizedSpaceliftConnectionSchema,
  SpaceliftConnectionListItemSchema
} from "../models/providers/spacelift/spacelift-connection-schemas";
import {
  SanitizedSshConnectionSchema,
  SshConnectionListItemSchema
} from "../models/providers/ssh/ssh-connection-schemas";
import {
  SanitizedStripeConnectionSchema,
  StripeConnectionListItemSchema
} from "../models/providers/stripe/stripe-connection-schemas";
import {
  SanitizedSupabaseConnectionSchema,
  SupabaseConnectionListItemSchema
} from "../models/providers/supabase/supabase-connection-schemas";
import {
  SanitizedTeamCityConnectionSchema,
  TeamCityConnectionListItemSchema
} from "../models/providers/teamcity/teamcity-connection-schemas";
import {
  SanitizedTerraformCloudConnectionSchema,
  TerraformCloudConnectionListItemSchema
} from "../models/providers/terraform-cloud/terraform-cloud-connection-schemas";
import {
  SanitizedTravisCIConnectionSchema,
  TravisCIConnectionListItemSchema
} from "../models/providers/travis-ci/travis-ci-connection-schemas";
import {
  SanitizedTriggerDevConnectionSchema,
  TriggerDevConnectionListItemSchema
} from "../models/providers/trigger-dev/trigger-dev-connection-schemas";
import {
  SanitizedUltraDNSConnectionSchema,
  UltraDNSConnectionListItemSchema
} from "../models/providers/ultradns/ultradns-connection-schema";
import {
  SanitizedVenafiTppConnectionSchema,
  VenafiTppConnectionListItemSchema
} from "../models/providers/venafi-tpp/venafi-tpp-connection-schemas";
import {
  SanitizedVenafiConnectionSchema,
  VenafiConnectionListItemSchema
} from "../models/providers/venafi/venafi-connection-schema";
import {
  SanitizedVercelConnectionSchema,
  VercelConnectionListItemSchema
} from "../models/providers/vercel/vercel-connection-schemas";
import {
  SanitizedWindmillConnectionSchema,
  WindmillConnectionListItemSchema
} from "../models/providers/windmill/windmill-connection-schemas";
import {
  SanitizedWinRMConnectionSchema,
  WinRMConnectionListItemSchema
} from "../models/providers/winrm/winrm-connection-schemas";
import {
  SanitizedZabbixConnectionSchema,
  ZabbixConnectionListItemSchema
} from "../models/providers/zabbix/zabbix-connection-schemas";
import {
  SanitizedZeroSslConnectionSchema,
  ZeroSslConnectionListItemSchema
} from "../models/providers/zerossl/zerossl-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

// can't use discriminated due to multiple schemas for certain apps
const SanitizedAppConnectionSchema = z.union([
  ...SanitizedAwsConnectionSchema.options,
  ...SanitizedGitHubConnectionSchema.options,
  ...SanitizedGitHubRadarConnectionSchema.options,
  ...SanitizedGcpConnectionSchema.options,
  ...SanitizedAzureKeyVaultConnectionSchema.options,
  ...SanitizedAzureAppConfigurationConnectionSchema.options,
  ...SanitizedAzureDevOpsConnectionSchema.options,
  ...SanitizedDatabricksConnectionSchema.options,
  ...SanitizedHumanitecConnectionSchema.options,
  ...SanitizedTerraformCloudConnectionSchema.options,
  ...SanitizedVercelConnectionSchema.options,
  ...SanitizedPostgresConnectionSchema.options,
  ...SanitizedMsSqlConnectionSchema.options,
  ...SanitizedMySqlConnectionSchema.options,
  ...SanitizedCamundaConnectionSchema.options,
  ...SanitizedAuth0ConnectionSchema.options,
  ...SanitizedHCVaultConnectionSchema.options,
  ...SanitizedAzureClientSecretsConnectionSchema.options,
  ...SanitizedWindmillConnectionSchema.options,
  ...SanitizedLdapConnectionSchema.options,
  ...SanitizedTeamCityConnectionSchema.options,
  ...SanitizedOCIConnectionSchema.options,
  ...SanitizedOracleDBConnectionSchema.options,
  ...SanitizedOnePassConnectionSchema.options,
  ...SanitizedHerokuConnectionSchema.options,
  ...SanitizedHasuraCloudConnectionSchema.options,
  ...SanitizedRenderConnectionSchema.options,
  ...SanitizedFlyioConnectionSchema.options,
  ...SanitizedTriggerDevConnectionSchema.options,
  ...SanitizedGitLabConnectionSchema.options,
  ...SanitizedCloudflareConnectionSchema.options,
  ...SanitizedBitbucketConnectionSchema.options,
  ...SanitizedZabbixConnectionSchema.options,
  ...SanitizedRailwayConnectionSchema.options,
  ...SanitizedChecklyConnectionSchema.options,
  ...SanitizedCircleCIConnectionSchema.options,
  ...SanitizedCloud66ConnectionSchema.options,
  ...SanitizedSupabaseConnectionSchema.options,
  ...SanitizedDigitalOceanConnectionSchema.options,
  ...SanitizedNetlifyConnectionSchema.options,
  ...SanitizedNorthflankConnectionSchema.options,
  ...SanitizedOktaConnectionSchema.options,
  ...SanitizedAzureADCSConnectionSchema.options,
  ...SanitizedADCSConnectionSchema.options,
  ...SanitizedWinRMConnectionSchema.options,
  ...SanitizedRedisConnectionSchema.options,
  ...SanitizedMongoDBConnectionSchema.options,
  ...SanitizedLaravelForgeConnectionSchema.options,
  ...SanitizedChefConnectionSchema.options,
  ...SanitizedDNSMadeEasyConnectionSchema.options,
  ...SanitizedUltraDNSConnectionSchema.options,
  ...SanitizedAzureDnsConnectionSchema.options,
  ...SanitizedOctopusDeployConnectionSchema.options,
  ...SanitizedSmbConnectionSchema.options,
  ...SanitizedSshConnectionSchema.options,
  ...SanitizedDbtConnectionSchema.options,
  ...SanitizedOpenRouterConnectionSchema.options,
  ...SanitizedOpenAIConnectionSchema.options,
  ...SanitizedAnthropicConnectionSchema.options,
  ...SanitizedDevinConnectionSchema.options,
  ...SanitizedAzureEntraIdConnectionSchema.options,
  ...SanitizedMicrosoftIntuneConnectionSchema.options,
  ...SanitizedVenafiConnectionSchema.options,
  ...SanitizedVenafiTppConnectionSchema.options,
  ...SanitizedExternalInfisicalConnectionSchema.options,
  ...SanitizedNetScalerConnectionSchema.options,
  ...SanitizedPaloAltoNetworksConnectionSchema.options,
  ...SanitizedKempLoadMasterConnectionSchema.options,
  ...SanitizedImpervaConnectionSchema.options,
  ...SanitizedDopplerConnectionSchema.options,
  ...SanitizedOvhConnectionSchema.options,
  ...SanitizedOnaConnectionSchema.options,
  ...SanitizedDigiCertConnectionSchema.options,
  ...SanitizedGoDaddyConnectionSchema.options,
  ...SanitizedZeroSslConnectionSchema.options,
  ...SanitizedTravisCIConnectionSchema.options,
  ...SanitizedSalesforceConnectionSchema.options,
  ...SanitizedSnowflakeConnectionSchema.options,
  ...SanitizedDatadogConnectionSchema.options,
  ...SanitizedF5BigIpConnectionSchema.options,
  ...SanitizedConvexConnectionSchema.options,
  ...SanitizedRundeckConnectionSchema.options,
  ...SanitizedPortainerConnectionSchema.options,
  ...SanitizedJenkinsConnectionSchema.options,
  ...SanitizedCoolifyConnectionSchema.options,
  ...SanitizedBuildkiteConnectionSchema.options,
  ...SanitizedQoveryConnectionSchema.options,
  ...SanitizedLiteLLMConnectionSchema.options,
  ...SanitizedFireworksConnectionSchema.options,
  ...SanitizedNutanixPrismCentralConnectionSchema.options,
  ...SanitizedPowerDnsConnectionSchema.options,
  ...SanitizedSpaceliftConnectionSchema.options,
  ...SanitizedDaytonaConnectionSchema.options,
  ...SanitizedStripeConnectionSchema.options,
  ...SanitizedKeeperConnectionSchema.options,
  ...SanitizedRedfishConnectionSchema.options,
  ...SanitizedServiceNowConnectionSchema.options,
  ...SanitizedS3CompatibleConnectionSchema.options,
  ...SanitizedAzureBlobStorageConnectionSchema.options,
  ...SanitizedJiraConnectionSchema.options,
  ...SanitizedClickHouseConnectionSchema.options,
  ...SanitizedIncidentIoConnectionSchema.options,
  ...SanitizedSentinelOneConnectionSchema.options,
  ...SanitizedLinearConnectionSchema.options,
  ...SanitizedRfc2136ConnectionSchema.options,
  ...SanitizedKubernetesConnectionSchema.options
]);

const AppConnectionOptionsSchema = z.discriminatedUnion("app", [
  AwsConnectionListItemSchema,
  GitHubConnectionListItemSchema,
  GitHubRadarConnectionListItemSchema,
  GcpConnectionListItemSchema,
  AzureKeyVaultConnectionListItemSchema,
  AzureAppConfigurationConnectionListItemSchema,
  AzureDevOpsConnectionListItemSchema,
  DatabricksConnectionListItemSchema,
  HumanitecConnectionListItemSchema,
  TerraformCloudConnectionListItemSchema,
  VercelConnectionListItemSchema,
  PostgresConnectionListItemSchema,
  MsSqlConnectionListItemSchema,
  MySqlConnectionListItemSchema,
  CamundaConnectionListItemSchema,
  Auth0ConnectionListItemSchema,
  HCVaultConnectionListItemSchema,
  AzureClientSecretsConnectionListItemSchema,
  WindmillConnectionListItemSchema,
  LdapConnectionListItemSchema,
  TeamCityConnectionListItemSchema,
  OCIConnectionListItemSchema,
  OracleDBConnectionListItemSchema,
  OnePassConnectionListItemSchema,
  HerokuConnectionListItemSchema,
  HasuraCloudConnectionListItemSchema,
  RenderConnectionListItemSchema,
  FlyioConnectionListItemSchema,
  TriggerDevConnectionListItemSchema,
  GitLabConnectionListItemSchema,
  CloudflareConnectionListItemSchema,
  BitbucketConnectionListItemSchema,
  ZabbixConnectionListItemSchema,
  RailwayConnectionListItemSchema,
  ChecklyConnectionListItemSchema,
  CircleCIConnectionListItemSchema,
  Cloud66ConnectionListItemSchema,
  SupabaseConnectionListItemSchema,
  DigitalOceanConnectionListItemSchema,
  NetlifyConnectionListItemSchema,
  NorthflankConnectionListItemSchema,
  OktaConnectionListItemSchema,
  AzureADCSConnectionListItemSchema,
  ADCSConnectionListItemSchema,
  WinRMConnectionListItemSchema,
  RedisConnectionListItemSchema,
  MongoDBConnectionListItemSchema,
  LaravelForgeConnectionListItemSchema,
  ChefConnectionListItemSchema,
  DNSMadeEasyConnectionListItemSchema,
  UltraDNSConnectionListItemSchema,
  AzureDnsConnectionListItemSchema,
  OctopusDeployConnectionListItemSchema,
  SmbConnectionListItemSchema,
  SshConnectionListItemSchema,
  DbtConnectionListItemSchema,
  OpenRouterConnectionListItemSchema,
  OpenAIConnectionListItemSchema,
  AzureEntraIdConnectionListItemSchema,
  MicrosoftIntuneConnectionListItemSchema,
  VenafiConnectionListItemSchema,
  VenafiTppConnectionListItemSchema,
  ExternalInfisicalConnectionListItemSchema,
  DopplerConnectionListItemSchema,
  NetScalerConnectionListItemSchema,
  PaloAltoNetworksConnectionListItemSchema,
  KempLoadMasterConnectionListItemSchema,
  ImpervaConnectionListItemSchema,
  AnthropicConnectionListItemSchema,
  OvhConnectionListItemSchema,
  DevinConnectionListItemSchema,
  OnaConnectionListItemSchema,
  DigiCertConnectionListItemSchema,
  GoDaddyConnectionListItemSchema,
  ZeroSslConnectionListItemSchema,
  TravisCIConnectionListItemSchema,
  SalesforceConnectionListItemSchema,
  SnowflakeConnectionListItemSchema,
  DatadogConnectionListItemSchema,
  F5BigIpConnectionListItemSchema,
  ConvexConnectionListItemSchema,
  RundeckConnectionListItemSchema,
  PortainerConnectionListItemSchema,
  JenkinsConnectionListItemSchema,
  CoolifyConnectionListItemSchema,
  BuildkiteConnectionListItemSchema,
  QoveryConnectionListItemSchema,
  LiteLLMConnectionListItemSchema,
  FireworksConnectionListItemSchema,
  NutanixPrismCentralConnectionListItemSchema,
  PowerDnsConnectionListItemSchema,
  SpaceliftConnectionListItemSchema,
  DaytonaConnectionListItemSchema,
  StripeConnectionListItemSchema,
  KeeperConnectionListItemSchema,
  RedfishConnectionListItemSchema,
  ServiceNowConnectionListItemSchema,
  S3CompatibleConnectionListItemSchema,
  AzureBlobStorageConnectionListItemSchema,
  JiraConnectionListItemSchema,
  ClickHouseConnectionListItemSchema,
  IncidentIoConnectionListItemSchema,
  SentinelOneConnectionListItemSchema,
  LinearConnectionListItemSchema,
  Rfc2136ConnectionListItemSchema,
  KubernetesConnectionListItemSchema
]);

export const registerAppConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  server.route({
    method: "GET",
    url: "/options",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listAppConnectionOptions",
      tags: [ApiDocsTags.AppConnections],
      description: "List the available App Connection Options.",
      querystring: z.object({
        projectType: z.nativeEnum(ProjectType).optional()
      }),
      response: {
        200: z.object({
          appConnectionOptions: AppConnectionOptionsSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const appConnectionOptions = await services.providerRegistry.listOptions(req.query.projectType);
      return { appConnectionOptions };
    }
  });

  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listAppConnections",
      tags: [ApiDocsTags.AppConnections],
      description: "List all the App Connections for the current organization or project.",
      querystring: z.object({
        projectId: z.string().optional().describe(AppConnections.LIST().projectId)
      }),
      response: {
        200: z.object({ appConnections: SanitizedAppConnectionSchema.array() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { projectId } = req.query;
      const appConnections = await services.appConnectionsService.listAppConnections(req.actor, undefined, projectId);

      await services.auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.GET_APP_CONNECTIONS,
          metadata: {
            count: appConnections.length,
            connectionIds: appConnections.map((connection) => connection.id)
          }
        }
      });

      return { appConnections };
    }
  });
};
