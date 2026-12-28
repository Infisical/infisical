import { z } from "zod";

import { ProjectType } from "@app/db/schemas";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags } from "@app/lib/api-docs/tags";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import {
  ChefConnectionListItemSchema,
  SanitizedChefConnectionSchema
} from "../../ee/router/schemas/chef-connection-schemas";
import {
  OCIConnectionListItemSchema,
  SanitizedOCIConnectionSchema
} from "../../ee/router/schemas/oci-connection-schemas";
import {
  OracleDBConnectionListItemSchema,
  SanitizedOracleDBConnectionSchema
} from "../../ee/router/schemas/oracledb-connection-schemas";
import { AppConnections } from "../models/app-connection-api-docs";
import {
  OnePassConnectionListItemSchema,
  SanitizedOnePassConnectionSchema
} from "./schemas/1password-connection-schemas";
import { ADCSConnectionListItemSchema, SanitizedADCSConnectionSchema } from "./schemas/adcs-connection-schemas";
import {
  AnthropicConnectionListItemSchema,
  SanitizedAnthropicConnectionSchema
} from "./schemas/anthropic-connection-schemas";
import { Auth0ConnectionListItemSchema, SanitizedAuth0ConnectionSchema } from "./schemas/auth0-connection-schemas";
import { AwsConnectionListItemSchema, SanitizedAwsConnectionSchema } from "./schemas/aws-connection-schemas";
import {
  AzureADCSConnectionListItemSchema,
  SanitizedAzureADCSConnectionSchema
} from "./schemas/azure-adcs-connection-schemas";
import {
  AzureAppConfigurationConnectionListItemSchema,
  SanitizedAzureAppConfigurationConnectionSchema
} from "./schemas/azure-app-configuration-connection-schemas";
import {
  AzureBlobStorageConnectionListItemSchema,
  SanitizedAzureBlobStorageConnectionSchema
} from "./schemas/azure-blob-storage-connection-schemas";
import {
  AzureClientSecretsConnectionListItemSchema,
  SanitizedAzureClientSecretsConnectionSchema
} from "./schemas/azure-client-secrets-connection-schemas";
import {
  AzureDevOpsConnectionListItemSchema,
  SanitizedAzureDevOpsConnectionSchema
} from "./schemas/azure-devops-schemas";
import {
  AzureDnsConnectionListItemSchema,
  SanitizedAzureDnsConnectionSchema
} from "./schemas/azure-dns-connection-schema";
import {
  AzureEntraIdConnectionListItemSchema,
  SanitizedAzureEntraIdConnectionSchema
} from "./schemas/azure-entra-id-connection-schemas";
import {
  AzureKeyVaultConnectionListItemSchema,
  SanitizedAzureKeyVaultConnectionSchema
} from "./schemas/azure-key-vault-connection-schemas";
import {
  BitbucketConnectionListItemSchema,
  SanitizedBitbucketConnectionSchema
} from "./schemas/bitbucket-connection-schemas";
import {
  BuildkiteConnectionListItemSchema,
  SanitizedBuildkiteConnectionSchema
} from "./schemas/buildkite-connection-schemas";
import { CamundaConnectionListItemSchema, SanitizedCamundaConnectionSchema } from "./schemas/camunda-connection-schema";
import {
  ChecklyConnectionListItemSchema,
  SanitizedChecklyConnectionSchema
} from "./schemas/checkly-connection-schemas";
import {
  CircleCIConnectionListItemSchema,
  SanitizedCircleCIConnectionSchema
} from "./schemas/circleci-connection-schemas";
import {
  ClickHouseConnectionListItemSchema,
  SanitizedClickHouseConnectionSchema
} from "./schemas/clickhouse-connection-schemas";
import {
  Cloud66ConnectionListItemSchema,
  SanitizedCloud66ConnectionSchema
} from "./schemas/cloud-66-connection-schemas";
import {
  CloudflareConnectionListItemSchema,
  SanitizedCloudflareConnectionSchema
} from "./schemas/cloudflare-connection-schema";
import { ConvexConnectionListItemSchema, SanitizedConvexConnectionSchema } from "./schemas/convex-connection-schemas";
import {
  CoolifyConnectionListItemSchema,
  SanitizedCoolifyConnectionSchema
} from "./schemas/coolify-connection-schemas";
import {
  DatabricksConnectionListItemSchema,
  SanitizedDatabricksConnectionSchema
} from "./schemas/databricks-connection-schemas";
import {
  DatadogConnectionListItemSchema,
  SanitizedDatadogConnectionSchema
} from "./schemas/datadog-connection-schemas";
import {
  DaytonaConnectionListItemSchema,
  SanitizedDaytonaConnectionSchema
} from "./schemas/daytona-connection-schemas";
import { DbtConnectionListItemSchema, SanitizedDbtConnectionSchema } from "./schemas/dbt-connection-schemas";
import {
  DenoDeployConnectionListItemSchema,
  SanitizedDenoDeployConnectionSchema
} from "./schemas/deno-deploy-connection-schemas";
import { DevinConnectionListItemSchema, SanitizedDevinConnectionSchema } from "./schemas/devin-connection-schemas";
import {
  DigiCertConnectionListItemSchema,
  SanitizedDigiCertConnectionSchema
} from "./schemas/digicert-connection-schemas";
import {
  DigitalOceanConnectionListItemSchema,
  SanitizedDigitalOceanConnectionSchema
} from "./schemas/digital-ocean-connection-schemas";
import {
  DNSMadeEasyConnectionListItemSchema,
  SanitizedDNSMadeEasyConnectionSchema
} from "./schemas/dns-made-easy-connection-schema";
import { DopplerConnectionListItemSchema, SanitizedDopplerConnectionSchema } from "./schemas/doppler-connection-schema";
import {
  ExternalInfisicalConnectionListItemSchema,
  SanitizedExternalInfisicalConnectionSchema
} from "./schemas/external-infisical-connection-schemas";
import {
  F5BigIpConnectionListItemSchema,
  SanitizedF5BigIpConnectionSchema
} from "./schemas/f5-big-ip-connection-schemas";
import {
  FireworksConnectionListItemSchema,
  SanitizedFireworksConnectionSchema
} from "./schemas/fireworks-connection-schemas";
import { FlyioConnectionListItemSchema, SanitizedFlyioConnectionSchema } from "./schemas/flyio-connection-schemas";
import { GcpConnectionListItemSchema, SanitizedGcpConnectionSchema } from "./schemas/gcp-connection-schemas";
import { GitHubConnectionListItemSchema, SanitizedGitHubConnectionSchema } from "./schemas/github-connection-schemas";
import {
  GitHubIacConnectionListItemSchema,
  SanitizedGitHubIacConnectionSchema
} from "./schemas/github-iac-connection-schemas";
import {
  GitHubRadarConnectionListItemSchema,
  SanitizedGitHubRadarConnectionSchema
} from "./schemas/github-radar-connection-schemas";
import { GitLabConnectionListItemSchema, SanitizedGitLabConnectionSchema } from "./schemas/gitlab-connection-schemas";
import {
  GoDaddyConnectionListItemSchema,
  SanitizedGoDaddyConnectionSchema
} from "./schemas/godaddy-connection-schemas";
import {
  HasuraCloudConnectionListItemSchema,
  SanitizedHasuraCloudConnectionSchema
} from "./schemas/hasura-cloud-connection-schemas";
import {
  HCVaultConnectionListItemSchema,
  SanitizedHCVaultConnectionSchema
} from "./schemas/hc-vault-connection-schemas";
import { HerokuConnectionListItemSchema, SanitizedHerokuConnectionSchema } from "./schemas/heroku-connection-schemas";
import {
  HumanitecConnectionListItemSchema,
  SanitizedHumanitecConnectionSchema
} from "./schemas/humanitec-connection-schemas";
import {
  ImpervaConnectionListItemSchema,
  SanitizedImpervaConnectionSchema
} from "./schemas/imperva-connection-schemas";
import {
  IncidentIoConnectionListItemSchema,
  SanitizedIncidentIoConnectionSchema
} from "./schemas/incident-io-connection-schemas";
import {
  JenkinsConnectionListItemSchema,
  SanitizedJenkinsConnectionSchema
} from "./schemas/jenkins-connection-schemas";
import { JiraConnectionListItemSchema, SanitizedJiraConnectionSchema } from "./schemas/jira-connection-schemas";
import { KeeperConnectionListItemSchema, SanitizedKeeperConnectionSchema } from "./schemas/keeper-connection-schemas";
import {
  KempLoadMasterConnectionListItemSchema,
  SanitizedKempLoadMasterConnectionSchema
} from "./schemas/kemp-loadmaster-connection-schemas";
import {
  KubernetesConnectionListItemSchema,
  SanitizedKubernetesConnectionSchema
} from "./schemas/kubernetes-connection-schemas";
import {
  LaravelForgeConnectionListItemSchema,
  SanitizedLaravelForgeConnectionSchema
} from "./schemas/laravel-forge-connection-schemas";
import { LdapConnectionListItemSchema, SanitizedLdapConnectionSchema } from "./schemas/ldap-connection-schemas";
import { LinearConnectionListItemSchema, SanitizedLinearConnectionSchema } from "./schemas/linear-connection-schemas";
import {
  LiteLLMConnectionListItemSchema,
  SanitizedLiteLLMConnectionSchema
} from "./schemas/litellm-connection-schemas";
import {
  MicrosoftIntuneConnectionListItemSchema,
  SanitizedMicrosoftIntuneConnectionSchema
} from "./schemas/microsoft-intune-connection-schemas";
import {
  MongoDBConnectionListItemSchema,
  SanitizedMongoDBConnectionSchema
} from "./schemas/mongodb-connection-schemas";
import { MsSqlConnectionListItemSchema, SanitizedMsSqlConnectionSchema } from "./schemas/mssql-connection-schemas";
import { MySqlConnectionListItemSchema, SanitizedMySqlConnectionSchema } from "./schemas/mysql-connection-schemas";
import {
  NetlifyConnectionListItemSchema,
  SanitizedNetlifyConnectionSchema
} from "./schemas/netlify-connection-schemas";
import {
  NetScalerConnectionListItemSchema,
  SanitizedNetScalerConnectionSchema
} from "./schemas/netscaler-connection-schemas";
import {
  NorthflankConnectionListItemSchema,
  SanitizedNorthflankConnectionSchema
} from "./schemas/northflank-connection-schemas";
import {
  NutanixPrismCentralConnectionListItemSchema,
  SanitizedNutanixPrismCentralConnectionSchema
} from "./schemas/nutanix-prism-central-connection-schemas";
import {
  OctopusDeployConnectionListItemSchema,
  SanitizedOctopusDeployConnectionSchema
} from "./schemas/octopus-deploy-connection-schemas";
import { OktaConnectionListItemSchema, SanitizedOktaConnectionSchema } from "./schemas/okta-connection-schemas";
import { OnaConnectionListItemSchema, SanitizedOnaConnectionSchema } from "./schemas/ona-connection-schemas";
import {
  OpenRouterConnectionListItemSchema,
  SanitizedOpenRouterConnectionSchema
} from "./schemas/open-router-connection-schemas";
import { OpenAIConnectionListItemSchema, SanitizedOpenAIConnectionSchema } from "./schemas/openai-connection-schemas";
import { OvhConnectionListItemSchema, SanitizedOvhConnectionSchema } from "./schemas/ovh-connection-schemas";
import {
  PaloAltoNetworksConnectionListItemSchema,
  SanitizedPaloAltoNetworksConnectionSchema
} from "./schemas/palo-alto-networks-connection-schemas";
import {
  PortainerConnectionListItemSchema,
  SanitizedPortainerConnectionSchema
} from "./schemas/portainer-connection-schemas";
import {
  PostgresConnectionListItemSchema,
  SanitizedPostgresConnectionSchema
} from "./schemas/postgres-connection-schemas";
import {
  PowerDnsConnectionListItemSchema,
  SanitizedPowerDnsConnectionSchema
} from "./schemas/powerdns-connection-schemas";
import { QoveryConnectionListItemSchema, SanitizedQoveryConnectionSchema } from "./schemas/qovery-connection-schemas";
import {
  RailwayConnectionListItemSchema,
  SanitizedRailwayConnectionSchema
} from "./schemas/railway-connection-schemas";
import {
  RedfishConnectionListItemSchema,
  SanitizedRedfishConnectionSchema
} from "./schemas/redfish-connection-schemas";
import { RedisConnectionListItemSchema, SanitizedRedisConnectionSchema } from "./schemas/redis-connection-schemas";
import { RenderConnectionListItemSchema, SanitizedRenderConnectionSchema } from "./schemas/render-connection-schema";
import {
  Rfc2136ConnectionListItemSchema,
  SanitizedRfc2136ConnectionSchema
} from "./schemas/rfc2136-connection-schemas";
import {
  RundeckConnectionListItemSchema,
  SanitizedRundeckConnectionSchema
} from "./schemas/rundeck-connection-schemas";
import {
  S3CompatibleConnectionListItemSchema,
  SanitizedS3CompatibleConnectionSchema
} from "./schemas/s3-compatible-connection-schemas";
import {
  SalesforceConnectionListItemSchema,
  SanitizedSalesforceConnectionSchema
} from "./schemas/salesforce-connection-schemas";
import {
  SentinelOneConnectionListItemSchema,
  SanitizedSentinelOneConnectionSchema
} from "./schemas/sentinelone-connection-schemas";
import {
  SanitizedServiceNowConnectionSchema,
  ServiceNowConnectionListItemSchema
} from "./schemas/servicenow-connection-schemas";
import { SanitizedSmbConnectionSchema, SmbConnectionListItemSchema } from "./schemas/smb-connection-schemas";
import {
  SanitizedSnowflakeConnectionSchema,
  SnowflakeConnectionListItemSchema
} from "./schemas/snowflake-connection-schemas";
import {
  SanitizedSpaceliftConnectionSchema,
  SpaceliftConnectionListItemSchema
} from "./schemas/spacelift-connection-schemas";
import { SanitizedSshConnectionSchema, SshConnectionListItemSchema } from "./schemas/ssh-connection-schemas";
import { SanitizedStripeConnectionSchema, StripeConnectionListItemSchema } from "./schemas/stripe-connection-schemas";
import {
  SanitizedSupabaseConnectionSchema,
  SupabaseConnectionListItemSchema
} from "./schemas/supabase-connection-schemas";
import {
  SanitizedTeamCityConnectionSchema,
  TeamCityConnectionListItemSchema
} from "./schemas/teamcity-connection-schemas";
import {
  SanitizedTerraformCloudConnectionSchema,
  TerraformCloudConnectionListItemSchema
} from "./schemas/terraform-cloud-connection-schemas";
import {
  SanitizedTravisCIConnectionSchema,
  TravisCIConnectionListItemSchema
} from "./schemas/travis-ci-connection-schemas";
import {
  SanitizedTriggerDevConnectionSchema,
  TriggerDevConnectionListItemSchema
} from "./schemas/trigger-dev-connection-schemas";
import {
  SanitizedUltraDNSConnectionSchema,
  UltraDNSConnectionListItemSchema
} from "./schemas/ultradns-connection-schema";
import { SanitizedVenafiConnectionSchema, VenafiConnectionListItemSchema } from "./schemas/venafi-connection-schema";
import {
  SanitizedVenafiTppConnectionSchema,
  VenafiTppConnectionListItemSchema
} from "./schemas/venafi-tpp-connection-schemas";
import { SanitizedVercelConnectionSchema, VercelConnectionListItemSchema } from "./schemas/vercel-connection-schemas";
import {
  SanitizedWindmillConnectionSchema,
  WindmillConnectionListItemSchema
} from "./schemas/windmill-connection-schemas";
import { SanitizedWinRMConnectionSchema, WinRMConnectionListItemSchema } from "./schemas/winrm-connection-schemas";
import { SanitizedZabbixConnectionSchema, ZabbixConnectionListItemSchema } from "./schemas/zabbix-connection-schemas";
import {
  SanitizedZeroSslConnectionSchema,
  ZeroSslConnectionListItemSchema
} from "./schemas/zerossl-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

// can't use discriminated due to multiple schemas for certain apps
const SanitizedAppConnectionSchema = z.union([
  ...SanitizedAwsConnectionSchema.options,
  ...SanitizedGitHubConnectionSchema.options,
  ...SanitizedGitHubRadarConnectionSchema.options,
  ...SanitizedGitHubIacConnectionSchema.options,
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
  ...SanitizedDenoDeployConnectionSchema.options,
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
  GitHubIacConnectionListItemSchema,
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
  DenoDeployConnectionListItemSchema,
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
