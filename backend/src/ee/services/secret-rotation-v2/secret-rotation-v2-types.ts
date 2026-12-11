import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { AuditLogInfo } from "@app/ee/services/audit-log/audit-log-types";
import { TSqlCredentialsRotationGeneratedCredentials } from "@app/ee/services/secret-rotation-v2/shared/sql-credentials/sql-credentials-rotation-types";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { OrderByDirection } from "@app/lib/types";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";
import { TConstraints } from "@app/services/secret-validation-rule/secret-validation-rule-types";
import { SecretsOrderBy } from "@app/services/secret/secret-types";

import { TGatewayPoolServiceFactory } from "../gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "../gateway-v2/gateway-v2-service";
import {
  TAuth0ClientSecretRotation,
  TAuth0ClientSecretRotationGeneratedCredentials,
  TAuth0ClientSecretRotationInput,
  TAuth0ClientSecretRotationListItem,
  TAuth0ClientSecretRotationWithConnection
} from "./auth0-client-secret";
import {
  TAwsIamUserSecretRotation,
  TAwsIamUserSecretRotationGeneratedCredentials,
  TAwsIamUserSecretRotationInput,
  TAwsIamUserSecretRotationListItem,
  TAwsIamUserSecretRotationWithConnection
} from "./aws-iam-user-secret";
import {
  TAzureClientSecretRotation,
  TAzureClientSecretRotationGeneratedCredentials,
  TAzureClientSecretRotationInput,
  TAzureClientSecretRotationListItem,
  TAzureClientSecretRotationWithConnection
} from "./azure-client-secret";
import {
  TClickHouseCredentialsRotation,
  TClickHouseCredentialsRotationInput,
  TClickHouseCredentialsRotationListItem,
  TClickHouseCredentialsRotationWithConnection
} from "./clickhouse-credentials";
import {
  TCloudflareApiTokenRotation,
  TCloudflareApiTokenRotationGeneratedCredentials,
  TCloudflareApiTokenRotationInput,
  TCloudflareApiTokenRotationListItem,
  TCloudflareApiTokenRotationWithConnection
} from "./cloudflare-api-token";
import {
  TCloudflareR2AccessKeyRotation,
  TCloudflareR2AccessKeyRotationGeneratedCredentials,
  TCloudflareR2AccessKeyRotationInput,
  TCloudflareR2AccessKeyRotationListItem,
  TCloudflareR2AccessKeyRotationWithConnection
} from "./cloudflare-r2-access-key";
import {
  TConvexAccessKeyRotation,
  TConvexAccessKeyRotationGeneratedCredentials,
  TConvexAccessKeyRotationInput,
  TConvexAccessKeyRotationListItem,
  TConvexAccessKeyRotationWithConnection
} from "./convex-access-key";
import {
  TDatabricksServicePrincipalSecretRotation,
  TDatabricksServicePrincipalSecretRotationGeneratedCredentials,
  TDatabricksServicePrincipalSecretRotationInput,
  TDatabricksServicePrincipalSecretRotationListItem,
  TDatabricksServicePrincipalSecretRotationWithConnection
} from "./databricks-service-principal-secret";
import {
  TDatadogApiKeyRotation,
  TDatadogApiKeyRotationGeneratedCredentials,
  TDatadogApiKeyRotationInput,
  TDatadogApiKeyRotationListItem,
  TDatadogApiKeyRotationWithConnection
} from "./datadog-api-key";
import {
  TDatadogApplicationKeySecretRotation,
  TDatadogApplicationKeySecretRotationGeneratedCredentials,
  TDatadogApplicationKeySecretRotationInput,
  TDatadogApplicationKeySecretRotationListItem,
  TDatadogApplicationKeySecretRotationWithConnection
} from "./datadog-application-key-secret";
import {
  TDbtServiceTokenRotation,
  TDbtServiceTokenRotationGeneratedCredentials,
  TDbtServiceTokenRotationInput,
  TDbtServiceTokenRotationListItem,
  TDbtServiceTokenRotationWithConnection
} from "./dbt-service-token/dbt-service-token-rotation-types";
import {
  TFireworksApiKeyRotation,
  TFireworksApiKeyRotationGeneratedCredentials,
  TFireworksApiKeyRotationInput,
  TFireworksApiKeyRotationListItem,
  TFireworksApiKeyRotationWithConnection
} from "./fireworks-api-key";
import {
  TGcpServiceAccountKeyRotation,
  TGcpServiceAccountKeyRotationGeneratedCredentials,
  TGcpServiceAccountKeyRotationInput,
  TGcpServiceAccountKeyRotationListItem,
  TGcpServiceAccountKeyRotationWithConnection
} from "./gcp-service-account-key";
import {
  TGitLabGroupAccessTokenRotation,
  TGitLabGroupAccessTokenRotationInput,
  TGitLabGroupAccessTokenRotationListItem,
  TGitLabGroupAccessTokenRotationWithConnection
} from "./gitlab-group-access-token";
import {
  TGitLabServiceAccountTokenRotation,
  TGitLabServiceAccountTokenRotationGeneratedCredentials,
  TGitLabServiceAccountTokenRotationInput,
  TGitLabServiceAccountTokenRotationListItem,
  TGitLabServiceAccountTokenRotationWithConnection
} from "./gitlab-service-account-token";
import {
  THcpTerraformTeamTokenRotation,
  THcpTerraformTeamTokenRotationGeneratedCredentials,
  THcpTerraformTeamTokenRotationInput,
  THcpTerraformTeamTokenRotationListItem,
  THcpTerraformTeamTokenRotationWithConnection
} from "./hcp-terraform-team-token";
import {
  THpIloRotation,
  THpIloRotationGeneratedCredentials,
  THpIloRotationInput,
  THpIloRotationListItem,
  THpIloRotationWithConnection
} from "./hp-ilo-rotation";
import {
  TLdapPasswordRotation,
  TLdapPasswordRotationGeneratedCredentials,
  TLdapPasswordRotationInput,
  TLdapPasswordRotationListItem,
  TLdapPasswordRotationWithConnection
} from "./ldap-password";
import {
  TLiteLLMApiKeyRotation,
  TLiteLLMApiKeyRotationGeneratedCredentials,
  TLiteLLMApiKeyRotationInput,
  TLiteLLMApiKeyRotationListItem,
  TLiteLLMApiKeyRotationWithConnection
} from "./litellm-api-key";
import {
  TMongoDBCredentialsRotation,
  TMongoDBCredentialsRotationInput,
  TMongoDBCredentialsRotationListItem,
  TMongoDBCredentialsRotationWithConnection
} from "./mongodb-credentials";
import {
  TMsSqlCredentialsRotation,
  TMsSqlCredentialsRotationInput,
  TMsSqlCredentialsRotationListItem,
  TMsSqlCredentialsRotationWithConnection
} from "./mssql-credentials";
import {
  TMySqlCredentialsRotation,
  TMySqlCredentialsRotationInput,
  TMySqlCredentialsRotationListItem,
  TMySqlCredentialsRotationWithConnection
} from "./mysql-credentials";
import {
  TOktaClientSecretRotation,
  TOktaClientSecretRotationGeneratedCredentials,
  TOktaClientSecretRotationInput,
  TOktaClientSecretRotationListItem,
  TOktaClientSecretRotationWithConnection
} from "./okta-client-secret";
import {
  TOpenRouterApiKeyRotation,
  TOpenRouterApiKeyRotationGeneratedCredentials,
  TOpenRouterApiKeyRotationInput,
  TOpenRouterApiKeyRotationListItem,
  TOpenRouterApiKeyRotationWithConnection
} from "./open-router-api-key";
import {
  TOpenAIServiceAccountRotation,
  TOpenAIServiceAccountRotationGeneratedCredentials,
  TOpenAIServiceAccountRotationInput,
  TOpenAIServiceAccountRotationListItem,
  TOpenAIServiceAccountRotationWithConnection
} from "./openai-service-account";
import {
  TOracleDBCredentialsRotation,
  TOracleDBCredentialsRotationInput,
  TOracleDBCredentialsRotationListItem,
  TOracleDBCredentialsRotationWithConnection
} from "./oracledb-credentials";
import {
  TPostgresCredentialsRotation,
  TPostgresCredentialsRotationInput,
  TPostgresCredentialsRotationListItem,
  TPostgresCredentialsRotationWithConnection
} from "./postgres-credentials";
import {
  TRedisCredentialsRotation,
  TRedisCredentialsRotationGeneratedCredentials,
  TRedisCredentialsRotationInput,
  TRedisCredentialsRotationListItem,
  TRedisCredentialsRotationWithConnection
} from "./redis-credentials/redis-credentials-rotation-types";
import {
  TSalesforceOauthCredentialsRotation,
  TSalesforceOauthCredentialsRotationGeneratedCredentials,
  TSalesforceOauthCredentialsRotationInput,
  TSalesforceOauthCredentialsRotationListItem,
  TSalesforceOauthCredentialsRotationWithConnection
} from "./salesforce-oauth-credentials";
import { TSecretRotationV2DALFactory } from "./secret-rotation-v2-dal";
import { SecretRotation } from "./secret-rotation-v2-enums";
import {
  TSnowflakeUserKeyPairRotation,
  TSnowflakeUserKeyPairRotationGeneratedCredentials,
  TSnowflakeUserKeyPairRotationInput,
  TSnowflakeUserKeyPairRotationListItem,
  TSnowflakeUserKeyPairRotationWithConnection
} from "./snowflake-user-key-pair";
import {
  TStripeApiKeyRotation,
  TStripeApiKeyRotationGeneratedCredentials,
  TStripeApiKeyRotationInput,
  TStripeApiKeyRotationListItem,
  TStripeApiKeyRotationWithConnection
} from "./stripe-api-key";
import {
  TSupabaseApiKeyRotation,
  TSupabaseApiKeyRotationGeneratedCredentials,
  TSupabaseApiKeyRotationInput,
  TSupabaseApiKeyRotationListItem,
  TSupabaseApiKeyRotationWithConnection
} from "./supabase-api-key";
import {
  TUnixLinuxLocalAccountRotation,
  TUnixLinuxLocalAccountRotationGeneratedCredentials,
  TUnixLinuxLocalAccountRotationInput,
  TUnixLinuxLocalAccountRotationListItem,
  TUnixLinuxLocalAccountRotationWithConnection
} from "./unix-linux-local-account-rotation";
import {
  TWindowsLocalAccountRotation,
  TWindowsLocalAccountRotationGeneratedCredentials,
  TWindowsLocalAccountRotationInput,
  TWindowsLocalAccountRotationListItem,
  TWindowsLocalAccountRotationWithConnection
} from "./windows-local-account-rotation";

export type TSecretRotationV2 =
  | TPostgresCredentialsRotation
  | TMsSqlCredentialsRotation
  | TMySqlCredentialsRotation
  | TOracleDBCredentialsRotation
  | TAuth0ClientSecretRotation
  | TAzureClientSecretRotation
  | TLdapPasswordRotation
  | TAwsIamUserSecretRotation
  | TOktaClientSecretRotation
  | TRedisCredentialsRotation
  | TMongoDBCredentialsRotation
  | TDatabricksServicePrincipalSecretRotation
  | TUnixLinuxLocalAccountRotation
  | TDbtServiceTokenRotation
  | TWindowsLocalAccountRotation
  | TOpenRouterApiKeyRotation
  | TLiteLLMApiKeyRotation
  | TOpenAIServiceAccountRotation
  | THpIloRotation
  | TSupabaseApiKeyRotation
  | TSalesforceOauthCredentialsRotation
  | TDatadogApplicationKeySecretRotation
  | TDatadogApiKeyRotation
  | TConvexAccessKeyRotation
  | TFireworksApiKeyRotation
  | TSnowflakeUserKeyPairRotation
  | TCloudflareApiTokenRotation
  | TCloudflareR2AccessKeyRotation
  | TStripeApiKeyRotation
  | TGcpServiceAccountKeyRotation
  | TClickHouseCredentialsRotation
  | TGitLabServiceAccountTokenRotation
  | TGitLabGroupAccessTokenRotation
  | THcpTerraformTeamTokenRotation;

export type TSecretRotationV2WithConnection =
  | TPostgresCredentialsRotationWithConnection
  | TMsSqlCredentialsRotationWithConnection
  | TMySqlCredentialsRotationWithConnection
  | TOracleDBCredentialsRotationWithConnection
  | TAuth0ClientSecretRotationWithConnection
  | TAzureClientSecretRotationWithConnection
  | TLdapPasswordRotationWithConnection
  | TAwsIamUserSecretRotationWithConnection
  | TOktaClientSecretRotationWithConnection
  | TRedisCredentialsRotationWithConnection
  | TMongoDBCredentialsRotationWithConnection
  | TDatabricksServicePrincipalSecretRotationWithConnection
  | TUnixLinuxLocalAccountRotationWithConnection
  | TDbtServiceTokenRotationWithConnection
  | TWindowsLocalAccountRotationWithConnection
  | TOpenRouterApiKeyRotationWithConnection
  | TLiteLLMApiKeyRotationWithConnection
  | TOpenAIServiceAccountRotationWithConnection
  | THpIloRotationWithConnection
  | TSupabaseApiKeyRotationWithConnection
  | TSalesforceOauthCredentialsRotationWithConnection
  | TDatadogApplicationKeySecretRotationWithConnection
  | TDatadogApiKeyRotationWithConnection
  | TConvexAccessKeyRotationWithConnection
  | TFireworksApiKeyRotationWithConnection
  | TSnowflakeUserKeyPairRotationWithConnection
  | TCloudflareApiTokenRotationWithConnection
  | TCloudflareR2AccessKeyRotationWithConnection
  | TStripeApiKeyRotationWithConnection
  | TGcpServiceAccountKeyRotationWithConnection
  | TClickHouseCredentialsRotationWithConnection
  | TGitLabServiceAccountTokenRotationWithConnection
  | TGitLabGroupAccessTokenRotationWithConnection
  | THcpTerraformTeamTokenRotationWithConnection;

export type TSecretRotationV2GeneratedCredentials =
  | TSqlCredentialsRotationGeneratedCredentials
  | TAuth0ClientSecretRotationGeneratedCredentials
  | TAzureClientSecretRotationGeneratedCredentials
  | TLdapPasswordRotationGeneratedCredentials
  | TAwsIamUserSecretRotationGeneratedCredentials
  | TOktaClientSecretRotationGeneratedCredentials
  | TRedisCredentialsRotationGeneratedCredentials
  | TDatabricksServicePrincipalSecretRotationGeneratedCredentials
  | TUnixLinuxLocalAccountRotationGeneratedCredentials
  | TDbtServiceTokenRotationGeneratedCredentials
  | TWindowsLocalAccountRotationGeneratedCredentials
  | TOpenRouterApiKeyRotationGeneratedCredentials
  | TLiteLLMApiKeyRotationGeneratedCredentials
  | TOpenAIServiceAccountRotationGeneratedCredentials
  | THpIloRotationGeneratedCredentials
  | TSupabaseApiKeyRotationGeneratedCredentials
  | TSalesforceOauthCredentialsRotationGeneratedCredentials
  | TDatadogApplicationKeySecretRotationGeneratedCredentials
  | TDatadogApiKeyRotationGeneratedCredentials
  | TConvexAccessKeyRotationGeneratedCredentials
  | TFireworksApiKeyRotationGeneratedCredentials
  | TSnowflakeUserKeyPairRotationGeneratedCredentials
  | TCloudflareApiTokenRotationGeneratedCredentials
  | TCloudflareR2AccessKeyRotationGeneratedCredentials
  | TStripeApiKeyRotationGeneratedCredentials
  | TGcpServiceAccountKeyRotationGeneratedCredentials
  | TGitLabServiceAccountTokenRotationGeneratedCredentials
  | THcpTerraformTeamTokenRotationGeneratedCredentials;

export type TSecretRotationV2Input =
  | TPostgresCredentialsRotationInput
  | TMsSqlCredentialsRotationInput
  | TMySqlCredentialsRotationInput
  | TOracleDBCredentialsRotationInput
  | TAuth0ClientSecretRotationInput
  | TAzureClientSecretRotationInput
  | TLdapPasswordRotationInput
  | TAwsIamUserSecretRotationInput
  | TOktaClientSecretRotationInput
  | TRedisCredentialsRotationInput
  | TMongoDBCredentialsRotationInput
  | TDatabricksServicePrincipalSecretRotationInput
  | TUnixLinuxLocalAccountRotationInput
  | TDbtServiceTokenRotationInput
  | TWindowsLocalAccountRotationInput
  | TOpenRouterApiKeyRotationInput
  | TLiteLLMApiKeyRotationInput
  | TOpenAIServiceAccountRotationInput
  | THpIloRotationInput
  | TSupabaseApiKeyRotationInput
  | TSalesforceOauthCredentialsRotationInput
  | TDatadogApplicationKeySecretRotationInput
  | TDatadogApiKeyRotationInput
  | TConvexAccessKeyRotationInput
  | TFireworksApiKeyRotationInput
  | TSnowflakeUserKeyPairRotationInput
  | TCloudflareApiTokenRotationInput
  | TCloudflareR2AccessKeyRotationInput
  | TStripeApiKeyRotationInput
  | TGcpServiceAccountKeyRotationInput
  | TClickHouseCredentialsRotationInput
  | TGitLabServiceAccountTokenRotationInput
  | TGitLabGroupAccessTokenRotationInput
  | THcpTerraformTeamTokenRotationInput;

export type TSecretRotationV2ListItem =
  | TPostgresCredentialsRotationListItem
  | TMsSqlCredentialsRotationListItem
  | TMySqlCredentialsRotationListItem
  | TOracleDBCredentialsRotationListItem
  | TAuth0ClientSecretRotationListItem
  | TAzureClientSecretRotationListItem
  | TLdapPasswordRotationListItem
  | TAwsIamUserSecretRotationListItem
  | TOktaClientSecretRotationListItem
  | TRedisCredentialsRotationListItem
  | TMongoDBCredentialsRotationListItem
  | TDatabricksServicePrincipalSecretRotationListItem
  | TUnixLinuxLocalAccountRotationListItem
  | TDbtServiceTokenRotationListItem
  | TWindowsLocalAccountRotationListItem
  | TOpenRouterApiKeyRotationListItem
  | TLiteLLMApiKeyRotationListItem
  | TOpenAIServiceAccountRotationListItem
  | THpIloRotationListItem
  | TSupabaseApiKeyRotationListItem
  | TSalesforceOauthCredentialsRotationListItem
  | TDatadogApplicationKeySecretRotationListItem
  | TDatadogApiKeyRotationListItem
  | TConvexAccessKeyRotationListItem
  | TFireworksApiKeyRotationListItem
  | TSnowflakeUserKeyPairRotationListItem
  | TCloudflareApiTokenRotationListItem
  | TCloudflareR2AccessKeyRotationListItem
  | TStripeApiKeyRotationListItem
  | TGcpServiceAccountKeyRotationListItem
  | TClickHouseCredentialsRotationListItem
  | TGitLabServiceAccountTokenRotationListItem
  | TGitLabGroupAccessTokenRotationListItem
  | THcpTerraformTeamTokenRotationListItem;

export type TSecretRotationV2TemporaryParameters =
  | TLdapPasswordRotationInput["temporaryParameters"]
  | TUnixLinuxLocalAccountRotationInput["temporaryParameters"]
  | TWindowsLocalAccountRotationInput["temporaryParameters"]
  | THpIloRotationInput["temporaryParameters"]
  | undefined;

export type TSecretRotationV2Raw = NonNullable<Awaited<ReturnType<TSecretRotationV2DALFactory["findById"]>>>;

export type TListSecretRotationsV2ByProjectId = {
  projectId: string;
  type?: SecretRotation;
};

export type TFindSecretRotationV2ByIdDTO = {
  rotationId: string;
  type: SecretRotation;
};

export type TRotateSecretRotationV2 = TFindSecretRotationV2ByIdDTO & { auditLogInfo: AuditLogInfo };

export type TCheckSecretRotationV2Credentials = TFindSecretRotationV2ByIdDTO & { auditLogInfo: AuditLogInfo };

export type TRotateAtUtc = { hours: number; minutes: number };

export type TFindSecretRotationV2ByNameDTO = {
  rotationName: string;
  secretPath: string;
  environment: string;
  projectId: string;
  type: SecretRotation;
};

export type TCreateSecretRotationV2DTO = Pick<
  TSecretRotationV2,
  "parameters" | "secretsMapping" | "description" | "rotationInterval" | "name" | "connectionId" | "projectId"
> & {
  type: SecretRotation;
  secretPath: string;
  environment: string;
  isAutoRotationEnabled?: boolean;
  rotateAtUtc?: TRotateAtUtc;
  temporaryParameters?: TSecretRotationV2TemporaryParameters;
};

export type TUpdateSecretRotationV2DTO = Partial<
  Omit<TCreateSecretRotationV2DTO, "projectId" | "connectionId" | "secretPath" | "environment">
> & {
  rotationId: string;
  type: SecretRotation;
  auditLogInfo: AuditLogInfo;
};

export type TDeleteSecretRotationV2DTO = {
  type: SecretRotation;
  rotationId: string;
  deleteSecrets: boolean;
  revokeGeneratedCredentials: boolean;
};

export type TMoveSecretRotationV2DTO = {
  type: SecretRotation;
  rotationId: string;
  destinationEnvironment: string;
  destinationSecretPath: string;
  overwriteDestination: boolean;
};

/** Minimal rotation shape needed to build a permission subject (env, path, connectionId). */
export type TSecretRotationV2PermissionContext = {
  environment: { slug: string };
  folder: { path: string };
  connection: { id: string };
};

export type TGetDashboardSecretRotationV2Count = {
  search?: string;
  projectId: string;
  secretPath: string;
  environments: string[];
};

export type TGetDashboardSecretRotationsV2 = {
  search?: string;
  projectId: string;
  secretPath: string;
  environments: string[];
  orderBy?: SecretsOrderBy;
  orderDirection?: OrderByDirection;
  limit: number;
  offset: number;
};

export type TQuickSearchSecretRotationsV2Filters = {
  offset?: number;
  limit?: number;
  orderBy?: SecretsOrderBy;
  orderDirection?: OrderByDirection;
  search?: string;
};

export type TQuickSearchSecretRotationsV2 = {
  projectId: string;
  folderMappings: { folderId: string; path: string; environment: string }[];
  filters: TQuickSearchSecretRotationsV2Filters;
};

export type TSecretRotationRotateGeneratedCredentials = {
  auditLogInfo?: AuditLogInfo;
  jobId?: string;
  shouldSendNotification?: boolean;
  isFinalAttempt?: boolean;
  isManualRotation?: boolean;
};

export type TSecretRotationRotateSecretsJobPayload = { rotationId: string; queuedAt: Date; isManualRotation?: boolean };
export type TSecretRotationSendNotificationJobPayload = {
  secretRotation: {
    id: string;
    name: string;
    type: string;
    projectId: string;
  };
};

// scott: the reason for the callback structure of the rotation factory is to facilitate, when possible,
// transactional behavior. By passing in the rotation mutation, if this mutation fails we can roll back the
// third party credential changes (when supported), preventing credentials getting out of sync

export type TRotationFactoryIssueCredentials<
  T extends TSecretRotationV2GeneratedCredentials,
  P extends TSecretRotationV2TemporaryParameters = undefined
> = (
  callback: (newCredentials: T[number]) => Promise<TSecretRotationV2Raw>,
  temporaryParameters?: P
) => Promise<TSecretRotationV2Raw>;

export type TRotationFactoryRevokeCredentials<T extends TSecretRotationV2GeneratedCredentials> = (
  generatedCredentials: T,
  callback: () => Promise<TSecretRotationV2Raw>
) => Promise<TSecretRotationV2Raw>;

export type TRotationFactoryRotateCredentials<T extends TSecretRotationV2GeneratedCredentials> = (
  credentialsToRevoke: T[number] | undefined,
  callback: (newCredentials: T[number]) => Promise<TSecretRotationV2Raw>,
  activeCredentials: T[number]
) => Promise<TSecretRotationV2Raw>;

export type TRotationFactoryGetSecretsPayload<T extends TSecretRotationV2GeneratedCredentials> = (
  generatedCredentials: T[number]
) => { key: string; value: string }[];

export type TRotationFactoryCheckActiveCredentials<T extends TSecretRotationV2GeneratedCredentials> = (
  activeCredentials: T[number]
) => Promise<void>;

// Password validation context passed to factories when an active
// secret-validation rule covers the rotation's project/env/path/provider.
// When present, factories that generate passwords must satisfy these
// constraints and ignore any user-provided passwordRequirements.
export type TRotationPasswordValidationContext = {
  constraints: TConstraints;
  ruleNames: string[];
};

export type TRotationFactory<
  T extends TSecretRotationV2WithConnection,
  C extends TSecretRotationV2GeneratedCredentials,
  P extends TSecretRotationV2TemporaryParameters = undefined
> = (
  secretRotation: T,
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById" | "update" | "updateById" | "transaction">,
  kmsDataKeyService: TKmsDataKeyService,
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">,
  gatewayPoolService: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">,
  keyStore: Pick<TKeyStoreFactory, "acquireLock">,
  instanceConfigService: TInstanceConfigService,
  passwordValidationContext?: TRotationPasswordValidationContext,
  oidcIssuerService?: Pick<TOidcIssuerServiceFactory, "signToken">
) => {
  issueCredentials: TRotationFactoryIssueCredentials<C, P>;
  revokeCredentials: TRotationFactoryRevokeCredentials<C>;
  rotateCredentials: TRotationFactoryRotateCredentials<C>;
  getSecretsPayload: TRotationFactoryGetSecretsPayload<C>;
  checkActiveCredentials?: TRotationFactoryCheckActiveCredentials<C>;
};
