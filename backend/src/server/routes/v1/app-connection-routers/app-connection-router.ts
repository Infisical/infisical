import { z } from "zod";

import { ProjectType } from "@app/db/schemas";
import { ChefConnectionListItemSchema, SanitizedChefConnectionSchema } from "@app/ee/services/app-connections/chef";
import { OCIConnectionListItemSchema, SanitizedOCIConnectionSchema } from "@app/ee/services/app-connections/oci";
import {
  OracleDBConnectionListItemSchema,
  SanitizedOracleDBConnectionSchema
} from "@app/ee/services/app-connections/oracledb";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ApiDocsTags, AppConnections } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import {
  OnePassConnectionListItemSchema,
  SanitizedOnePassConnectionSchema
} from "@app/services/app-connection/1password";
import {
  ADCSConnectionListItemSchema,
  SanitizedADCSConnectionSchema
} from "@app/services/app-connection/adcs/adcs-connection-schemas";
import {
  AnthropicConnectionListItemSchema,
  SanitizedAnthropicConnectionSchema
} from "@app/services/app-connection/anthropic";
import { Auth0ConnectionListItemSchema, SanitizedAuth0ConnectionSchema } from "@app/services/app-connection/auth0";
import { AwsConnectionListItemSchema, SanitizedAwsConnectionSchema } from "@app/services/app-connection/aws";
import {
  AzureADCSConnectionListItemSchema,
  SanitizedAzureADCSConnectionSchema
} from "@app/services/app-connection/azure-adcs/azure-adcs-connection-schemas";
import {
  AzureAppConfigurationConnectionListItemSchema,
  SanitizedAzureAppConfigurationConnectionSchema
} from "@app/services/app-connection/azure-app-configuration";
import {
  AzureBlobStorageConnectionListItemSchema,
  SanitizedAzureBlobStorageConnectionSchema
} from "@app/services/app-connection/azure-blob-storage";
import {
  AzureClientSecretsConnectionListItemSchema,
  SanitizedAzureClientSecretsConnectionSchema
} from "@app/services/app-connection/azure-client-secrets";
import {
  AzureDevOpsConnectionListItemSchema,
  SanitizedAzureDevOpsConnectionSchema
} from "@app/services/app-connection/azure-devops/azure-devops-schemas";
import {
  AzureDnsConnectionListItemSchema,
  SanitizedAzureDnsConnectionSchema
} from "@app/services/app-connection/azure-dns/azure-dns-connection-schema";
import {
  AzureEntraIdConnectionListItemSchema,
  SanitizedAzureEntraIdConnectionSchema
} from "@app/services/app-connection/azure-entra-id";
import {
  AzureKeyVaultConnectionListItemSchema,
  SanitizedAzureKeyVaultConnectionSchema
} from "@app/services/app-connection/azure-key-vault";
import {
  BitbucketConnectionListItemSchema,
  SanitizedBitbucketConnectionSchema
} from "@app/services/app-connection/bitbucket";
import {
  BuildkiteConnectionListItemSchema,
  SanitizedBuildkiteConnectionSchema
} from "@app/services/app-connection/buildkite";
import {
  CamundaConnectionListItemSchema,
  SanitizedCamundaConnectionSchema
} from "@app/services/app-connection/camunda";
import {
  ChecklyConnectionListItemSchema,
  SanitizedChecklyConnectionSchema
} from "@app/services/app-connection/checkly";
import {
  CircleCIConnectionListItemSchema,
  SanitizedCircleCIConnectionSchema
} from "@app/services/app-connection/circleci";
import {
  ClickHouseConnectionListItemSchema,
  SanitizedClickHouseConnectionSchema
} from "@app/services/app-connection/clickhouse";
import {
  Cloud66ConnectionListItemSchema,
  SanitizedCloud66ConnectionSchema
} from "@app/services/app-connection/cloud-66";
import {
  CloudflareConnectionListItemSchema,
  SanitizedCloudflareConnectionSchema
} from "@app/services/app-connection/cloudflare/cloudflare-connection-schema";
import { ConvexConnectionListItemSchema, SanitizedConvexConnectionSchema } from "@app/services/app-connection/convex";
import {
  CoolifyConnectionListItemSchema,
  SanitizedCoolifyConnectionSchema
} from "@app/services/app-connection/coolify";
import {
  DatabricksConnectionListItemSchema,
  SanitizedDatabricksConnectionSchema
} from "@app/services/app-connection/databricks";
import {
  DatadogConnectionListItemSchema,
  SanitizedDatadogConnectionSchema
} from "@app/services/app-connection/datadog";
import {
  DaytonaConnectionListItemSchema,
  SanitizedDaytonaConnectionSchema
} from "@app/services/app-connection/daytona";
import { DbtConnectionListItemSchema, SanitizedDbtConnectionSchema } from "@app/services/app-connection/dbt";
import {
  DenoDeployConnectionListItemSchema,
  SanitizedDenoDeployConnectionSchema
} from "@app/services/app-connection/deno-deploy";
import { DevinConnectionListItemSchema, SanitizedDevinConnectionSchema } from "@app/services/app-connection/devin";
import {
  DigiCertConnectionListItemSchema,
  SanitizedDigiCertConnectionSchema
} from "@app/services/app-connection/digicert";
import {
  DigitalOceanConnectionListItemSchema,
  SanitizedDigitalOceanConnectionSchema
} from "@app/services/app-connection/digital-ocean";
import {
  DNSMadeEasyConnectionListItemSchema,
  SanitizedDNSMadeEasyConnectionSchema
} from "@app/services/app-connection/dns-made-easy/dns-made-easy-connection-schema";
import {
  DopplerConnectionListItemSchema,
  SanitizedDopplerConnectionSchema
} from "@app/services/app-connection/doppler/doppler-connection-schema";
import {
  ExternalInfisicalConnectionListItemSchema,
  SanitizedExternalInfisicalConnectionSchema
} from "@app/services/app-connection/external-infisical";
import {
  F5BigIpConnectionListItemSchema,
  SanitizedF5BigIpConnectionSchema
} from "@app/services/app-connection/f5-big-ip";
import {
  FireworksConnectionListItemSchema,
  SanitizedFireworksConnectionSchema
} from "@app/services/app-connection/fireworks";
import { FlyioConnectionListItemSchema, SanitizedFlyioConnectionSchema } from "@app/services/app-connection/flyio";
import { GcpConnectionListItemSchema, SanitizedGcpConnectionSchema } from "@app/services/app-connection/gcp";
import { GitHubConnectionListItemSchema, SanitizedGitHubConnectionSchema } from "@app/services/app-connection/github";
import {
  GitHubIacConnectionListItemSchema,
  SanitizedGitHubIacConnectionSchema
} from "@app/services/app-connection/github-iac";
import {
  GitHubRadarConnectionListItemSchema,
  SanitizedGitHubRadarConnectionSchema
} from "@app/services/app-connection/github-radar";
import { GitLabConnectionListItemSchema, SanitizedGitLabConnectionSchema } from "@app/services/app-connection/gitlab";
import {
  GoDaddyConnectionListItemSchema,
  SanitizedGoDaddyConnectionSchema
} from "@app/services/app-connection/godaddy";
import {
  HasuraCloudConnectionListItemSchema,
  SanitizedHasuraCloudConnectionSchema
} from "@app/services/app-connection/hasura-cloud";
import {
  HCVaultConnectionListItemSchema,
  SanitizedHCVaultConnectionSchema
} from "@app/services/app-connection/hc-vault";
import { HerokuConnectionListItemSchema, SanitizedHerokuConnectionSchema } from "@app/services/app-connection/heroku";
import {
  HumanitecConnectionListItemSchema,
  SanitizedHumanitecConnectionSchema
} from "@app/services/app-connection/humanitec";
import {
  ImpervaConnectionListItemSchema,
  SanitizedImpervaConnectionSchema
} from "@app/services/app-connection/imperva";
import {
  IncidentIoConnectionListItemSchema,
  SanitizedIncidentIoConnectionSchema
} from "@app/services/app-connection/incident-io";
import {
  JenkinsConnectionListItemSchema,
  SanitizedJenkinsConnectionSchema
} from "@app/services/app-connection/jenkins";
import { JiraConnectionListItemSchema, SanitizedJiraConnectionSchema } from "@app/services/app-connection/jira";
import { KeeperConnectionListItemSchema, SanitizedKeeperConnectionSchema } from "@app/services/app-connection/keeper";
import {
  KempLoadMasterConnectionListItemSchema,
  SanitizedKempLoadMasterConnectionSchema
} from "@app/services/app-connection/kemp-loadmaster";
import {
  KubernetesConnectionListItemSchema,
  SanitizedKubernetesConnectionSchema
} from "@app/services/app-connection/kubernetes";
import {
  LaravelForgeConnectionListItemSchema,
  SanitizedLaravelForgeConnectionSchema
} from "@app/services/app-connection/laravel-forge";
import { LdapConnectionListItemSchema, SanitizedLdapConnectionSchema } from "@app/services/app-connection/ldap";
import { LinearConnectionListItemSchema, SanitizedLinearConnectionSchema } from "@app/services/app-connection/linear";
import {
  LiteLLMConnectionListItemSchema,
  SanitizedLiteLLMConnectionSchema
} from "@app/services/app-connection/litellm";
import {
  MicrosoftIntuneConnectionListItemSchema,
  SanitizedMicrosoftIntuneConnectionSchema
} from "@app/services/app-connection/microsoft-intune";
import {
  MongoDBConnectionListItemSchema,
  SanitizedMongoDBConnectionSchema
} from "@app/services/app-connection/mongodb";
import { MsSqlConnectionListItemSchema, SanitizedMsSqlConnectionSchema } from "@app/services/app-connection/mssql";
import { MySqlConnectionListItemSchema, SanitizedMySqlConnectionSchema } from "@app/services/app-connection/mysql";
import {
  NetlifyConnectionListItemSchema,
  SanitizedNetlifyConnectionSchema
} from "@app/services/app-connection/netlify";
import {
  NetScalerConnectionListItemSchema,
  SanitizedNetScalerConnectionSchema
} from "@app/services/app-connection/netscaler";
import {
  NorthflankConnectionListItemSchema,
  SanitizedNorthflankConnectionSchema
} from "@app/services/app-connection/northflank";
import {
  NutanixPrismCentralConnectionListItemSchema,
  SanitizedNutanixPrismCentralConnectionSchema
} from "@app/services/app-connection/nutanix-prism-central";
import {
  OctopusDeployConnectionListItemSchema,
  SanitizedOctopusDeployConnectionSchema
} from "@app/services/app-connection/octopus-deploy";
import { OktaConnectionListItemSchema, SanitizedOktaConnectionSchema } from "@app/services/app-connection/okta";
import { OnaConnectionListItemSchema, SanitizedOnaConnectionSchema } from "@app/services/app-connection/ona";
import {
  OpenRouterConnectionListItemSchema,
  SanitizedOpenRouterConnectionSchema
} from "@app/services/app-connection/open-router";
import { OpenAIConnectionListItemSchema, SanitizedOpenAIConnectionSchema } from "@app/services/app-connection/openai";
import { OvhConnectionListItemSchema, SanitizedOvhConnectionSchema } from "@app/services/app-connection/ovh";
import {
  PaloAltoNetworksConnectionListItemSchema,
  SanitizedPaloAltoNetworksConnectionSchema
} from "@app/services/app-connection/palo-alto-networks";
import {
  PortainerConnectionListItemSchema,
  SanitizedPortainerConnectionSchema
} from "@app/services/app-connection/portainer";
import {
  PostgresConnectionListItemSchema,
  SanitizedPostgresConnectionSchema
} from "@app/services/app-connection/postgres";
import {
  PowerDnsConnectionListItemSchema,
  SanitizedPowerDnsConnectionSchema
} from "@app/services/app-connection/powerdns";
import { QoveryConnectionListItemSchema, SanitizedQoveryConnectionSchema } from "@app/services/app-connection/qovery";
import {
  RailwayConnectionListItemSchema,
  SanitizedRailwayConnectionSchema
} from "@app/services/app-connection/railway";
import {
  RedfishConnectionListItemSchema,
  SanitizedRedfishConnectionSchema
} from "@app/services/app-connection/redfish";
import { RedisConnectionListItemSchema, SanitizedRedisConnectionSchema } from "@app/services/app-connection/redis";
import {
  RenderConnectionListItemSchema,
  SanitizedRenderConnectionSchema
} from "@app/services/app-connection/render/render-connection-schema";
import {
  Rfc2136ConnectionListItemSchema,
  SanitizedRfc2136ConnectionSchema
} from "@app/services/app-connection/rfc2136";
import {
  RundeckConnectionListItemSchema,
  SanitizedRundeckConnectionSchema
} from "@app/services/app-connection/rundeck";
import {
  S3CompatibleConnectionListItemSchema,
  SanitizedS3CompatibleConnectionSchema
} from "@app/services/app-connection/s3-compatible";
import {
  SalesforceConnectionListItemSchema,
  SanitizedSalesforceConnectionSchema
} from "@app/services/app-connection/salesforce";
import {
  SentinelOneConnectionListItemSchema,
  SanitizedSentinelOneConnectionSchema
} from "@app/services/app-connection/sentinelone";
import {
  SanitizedServiceNowConnectionSchema,
  ServiceNowConnectionListItemSchema
} from "@app/services/app-connection/servicenow";
import { SanitizedSmbConnectionSchema, SmbConnectionListItemSchema } from "@app/services/app-connection/smb";
import {
  SanitizedSnowflakeConnectionSchema,
  SnowflakeConnectionListItemSchema
} from "@app/services/app-connection/snowflake";
import {
  SanitizedSpaceliftConnectionSchema,
  SpaceliftConnectionListItemSchema
} from "@app/services/app-connection/spacelift";
import { SanitizedSshConnectionSchema, SshConnectionListItemSchema } from "@app/services/app-connection/ssh";
import { SanitizedStripeConnectionSchema, StripeConnectionListItemSchema } from "@app/services/app-connection/stripe";
import {
  SanitizedSupabaseConnectionSchema,
  SupabaseConnectionListItemSchema
} from "@app/services/app-connection/supabase";
import {
  SanitizedTeamCityConnectionSchema,
  TeamCityConnectionListItemSchema
} from "@app/services/app-connection/teamcity";
import {
  SanitizedTerraformCloudConnectionSchema,
  TerraformCloudConnectionListItemSchema
} from "@app/services/app-connection/terraform-cloud";
import {
  SanitizedTravisCIConnectionSchema,
  TravisCIConnectionListItemSchema
} from "@app/services/app-connection/travis-ci";
import {
  SanitizedTriggerDevConnectionSchema,
  TriggerDevConnectionListItemSchema
} from "@app/services/app-connection/trigger-dev";
import {
  SanitizedUltraDNSConnectionSchema,
  UltraDNSConnectionListItemSchema
} from "@app/services/app-connection/ultradns/ultradns-connection-schema";
import { SanitizedVenafiConnectionSchema, VenafiConnectionListItemSchema } from "@app/services/app-connection/venafi";
import {
  SanitizedVenafiTppConnectionSchema,
  VenafiTppConnectionListItemSchema
} from "@app/services/app-connection/venafi-tpp";
import { SanitizedVercelConnectionSchema, VercelConnectionListItemSchema } from "@app/services/app-connection/vercel";
import {
  SanitizedWindmillConnectionSchema,
  WindmillConnectionListItemSchema
} from "@app/services/app-connection/windmill";
import {
  SanitizedWinRMConnectionSchema,
  WinRMConnectionListItemSchema
} from "@app/services/app-connection/winrm/winrm-connection-schemas";
import { SanitizedZabbixConnectionSchema, ZabbixConnectionListItemSchema } from "@app/services/app-connection/zabbix";
import {
  SanitizedZeroSslConnectionSchema,
  ZeroSslConnectionListItemSchema
} from "@app/services/app-connection/zerossl";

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

export const registerAppConnectionRouter = async (server: FastifyZodProvider) => {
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
      const appConnectionOptions = await server.services.appConnection.listAppConnectionOptions(req.query.projectType);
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
      const appConnections = await server.services.appConnection.listAppConnections(req.actor, undefined, projectId);

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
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
