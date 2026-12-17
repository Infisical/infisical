import { z } from "zod";

import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { Auth0ClientSecretRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/auth0-client-secret";
import { AwsIamUserSecretRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/aws-iam-user-secret";
import { AzureClientSecretRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/azure-client-secret";
import { ClickHouseCredentialsRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/clickhouse-credentials";
import { CloudflareApiTokenRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/cloudflare-api-token";
import { CloudflareR2AccessKeyRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/cloudflare-r2-access-key";
import { ConvexAccessKeyRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/convex-access-key";
import { DatabricksServicePrincipalSecretRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/databricks-service-principal-secret";
import { DatadogApiKeyRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/datadog-api-key";
import { DatadogApplicationKeySecretRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/datadog-application-key-secret";
import { DbtServiceTokenRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/dbt-service-token";
import { FireworksApiKeyRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/fireworks-api-key";
import { GcpServiceAccountKeyRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/gcp-service-account-key";
import { GitLabGroupAccessTokenRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/gitlab-group-access-token";
import { GitLabServiceAccountTokenRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/gitlab-service-account-token";
import { HcpTerraformTeamTokenRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/hcp-terraform-team-token";
import { HpIloRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/hp-ilo-rotation";
import { LdapPasswordRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/ldap-password";
import { LiteLLMApiKeyRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/litellm-api-key";
import { MongoDBCredentialsRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/mongodb-credentials";
import { MsSqlCredentialsRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/mssql-credentials";
import { MySqlCredentialsRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/mysql-credentials";
import { OktaClientSecretRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/okta-client-secret";
import { OpenRouterApiKeyRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/open-router-api-key";
import { OpenAIServiceAccountRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/openai-service-account";
import { OracleDBCredentialsRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/oracledb-credentials";
import { PostgresCredentialsRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/postgres-credentials";
import { RedisCredentialsRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/redis-credentials";
import { SalesforceOauthCredentialsRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/salesforce-oauth-credentials";
import { SecretRotationV2Schema } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-union-schema";
import { SnowflakeUserKeyPairRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/snowflake-user-key-pair";
import { StripeApiKeyRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/stripe-api-key";
import { SupabaseApiKeyRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/supabase-api-key";
import { UnixLinuxLocalAccountRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/unix-linux-local-account-rotation";
import { WindowsLocalAccountRotationListItemSchema } from "@app/ee/services/secret-rotation-v2/windows-local-account-rotation";
import { ApiDocsTags, SecretRotations } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

const SecretRotationV2OptionsSchema = z.discriminatedUnion("type", [
  PostgresCredentialsRotationListItemSchema,
  MsSqlCredentialsRotationListItemSchema,
  MySqlCredentialsRotationListItemSchema,
  OracleDBCredentialsRotationListItemSchema,
  Auth0ClientSecretRotationListItemSchema,
  AzureClientSecretRotationListItemSchema,
  AwsIamUserSecretRotationListItemSchema,
  LdapPasswordRotationListItemSchema,
  OktaClientSecretRotationListItemSchema,
  RedisCredentialsRotationListItemSchema,
  MongoDBCredentialsRotationListItemSchema,
  DatabricksServicePrincipalSecretRotationListItemSchema,
  UnixLinuxLocalAccountRotationListItemSchema,
  DbtServiceTokenRotationListItemSchema,
  WindowsLocalAccountRotationListItemSchema,
  OpenRouterApiKeyRotationListItemSchema,
  LiteLLMApiKeyRotationListItemSchema,
  OpenAIServiceAccountRotationListItemSchema,
  HpIloRotationListItemSchema,
  SupabaseApiKeyRotationListItemSchema,
  SalesforceOauthCredentialsRotationListItemSchema,
  DatadogApplicationKeySecretRotationListItemSchema,
  DatadogApiKeyRotationListItemSchema,
  ConvexAccessKeyRotationListItemSchema,
  FireworksApiKeyRotationListItemSchema,
  SnowflakeUserKeyPairRotationListItemSchema,
  CloudflareApiTokenRotationListItemSchema,
  CloudflareR2AccessKeyRotationListItemSchema,
  StripeApiKeyRotationListItemSchema,
  GcpServiceAccountKeyRotationListItemSchema,
  ClickHouseCredentialsRotationListItemSchema,
  GitLabServiceAccountTokenRotationListItemSchema,
  GitLabGroupAccessTokenRotationListItemSchema,
  HcpTerraformTeamTokenRotationListItemSchema
]);

export const registerSecretRotationV2Router = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/options",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listSecretRotationOptions",
      tags: [ApiDocsTags.SecretRotations],
      description: "List the available Secret Rotation Options.",
      response: {
        200: z.object({
          secretRotationOptions: SecretRotationV2OptionsSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: () => {
      const secretRotationOptions = server.services.secretRotationV2.listSecretRotationOptions();
      return { secretRotationOptions };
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
      operationId: "listSecretRotations",
      tags: [ApiDocsTags.SecretRotations],
      description: "List all the Secret Rotations for the specified project.",
      querystring: z.object({
        projectId: z.string().trim().min(1, "Project ID required").describe(SecretRotations.LIST().projectId)
      }),
      response: {
        200: z.object({ secretRotations: SecretRotationV2Schema.array() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        query: { projectId },
        actor
      } = req;

      const secretRotations = await server.services.secretRotationV2.listSecretRotationsByProjectId(
        { projectId },
        actor
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId,
        event: {
          type: EventType.GET_SECRET_ROTATIONS,
          metadata: {
            rotationIds: secretRotations.map((sync) => sync.id),
            count: secretRotations.length
          }
        }
      });

      return { secretRotations };
    }
  });
};
