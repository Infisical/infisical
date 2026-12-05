import { useFormContext } from "react-hook-form";

import { SecretRotation } from "@app/hooks/api/secretRotationsV2";

import { TSecretRotationV2Form } from "../schemas";
import { Auth0ClientSecretRotationSecretsMappingFields } from "./Auth0ClientSecretRotationSecretsMappingFields";
import { AwsIamUserSecretRotationSecretsMappingFields } from "./AwsIamUserSecretRotationSecretsMappingFields";
import { AzureClientSecretRotationSecretsMappingFields } from "./AzureClientSecretRotationSecretsMappingFields";
import { CloudflareApiTokenRotationSecretsMappingFields } from "./CloudflareApiTokenRotationSecretsMappingFields";
import { CloudflareR2AccessKeyRotationSecretsMappingFields } from "./CloudflareR2AccessKeyRotationSecretsMappingFields";
import { ConvexAccessKeyRotationSecretsMappingFields } from "./ConvexAccessKeyRotationSecretsMappingFields";
import { DatabricksServicePrincipalSecretRotationSecretsMappingFields } from "./DatabricksServicePrincipalSecretRotationSecretsMappingFields";
import { DatadogApiKeyRotationSecretsMappingFields } from "./DatadogApiKeyRotationSecretsMappingFields";
import { DatadogApplicationKeySecretRotationSecretsMappingFields } from "./DatadogApplicationKeySecretRotationSecretsMappingFields";
import { DbtServiceTokenRotationSecretsMappingFields } from "./DbtServiceTokenRotationSecretsMappingFields";
import { FireworksApiKeyRotationSecretsMappingFields } from "./FireworksApiKeyRotationSecretsMappingFields";
import { GcpServiceAccountKeyRotationSecretsMappingFields } from "./GcpServiceAccountKeyRotationSecretsMappingFields";
import { HcpTerraformTeamTokenRotationSecretsMappingFields } from "./HcpTerraformTeamTokenRotationSecretsMappingFields";
import { HpIloRotationSecretsMappingFields } from "./HpIloRotationSecretsMappingFields";
import { LdapPasswordRotationSecretsMappingFields } from "./LdapPasswordRotationSecretsMappingFields";
import { LiteLLMApiKeyRotationSecretsMappingFields } from "./LiteLLMApiKeyRotationSecretsMappingFields";
import { OktaClientSecretRotationSecretsMappingFields } from "./OktaClientSecretRotationSecretsMappingFields";
import { OpenAIServiceAccountRotationSecretsMappingFields } from "./OpenAIServiceAccountRotationSecretsMappingFields";
import { OpenRouterApiKeyRotationSecretsMappingFields } from "./OpenRouterApiKeyRotationSecretsMappingFields";
import { RedisCredentialsRotationSecretsMappingFields } from "./RedisCredentialsRotationSecretsMappingFields";
import { SalesforceOauthCredentialsRotationSecretsMappingFields } from "./SalesforceOauthCredentialsRotationSecretsMappingFields";
import {
  GitLabTokenRotationSecretsMappingFields,
  SqlCredentialsRotationSecretsMappingFields
} from "./shared";
import { SnowflakeUserKeyPairRotationSecretsMappingFields } from "./SnowflakeUserKeyPairRotationSecretsMappingFields";
import { StripeApiKeyRotationSecretsMappingFields } from "./StripeApiKeyRotationSecretsMappingFields";
import { SupabaseApiKeyRotationSecretsMappingFields } from "./SupabaseApiKeyRotationSecretsMappingFields";
import { UnixLinuxLocalAccountRotationSecretsMappingFields } from "./UnixLinuxLocalAccountRotationSecretsMappingFields";
import { WindowsLocalAccountRotationSecretsMappingFields } from "./WindowsLocalAccountRotationSecretsMappingFields";

const COMPONENT_MAP: Record<SecretRotation, React.FC> = {
  [SecretRotation.PostgresCredentials]: SqlCredentialsRotationSecretsMappingFields,
  [SecretRotation.MsSqlCredentials]: SqlCredentialsRotationSecretsMappingFields,
  [SecretRotation.MySqlCredentials]: SqlCredentialsRotationSecretsMappingFields,
  [SecretRotation.OracleDBCredentials]: SqlCredentialsRotationSecretsMappingFields,
  [SecretRotation.Auth0ClientSecret]: Auth0ClientSecretRotationSecretsMappingFields,
  [SecretRotation.AzureClientSecret]: AzureClientSecretRotationSecretsMappingFields,
  [SecretRotation.LdapPassword]: LdapPasswordRotationSecretsMappingFields,
  [SecretRotation.AwsIamUserSecret]: AwsIamUserSecretRotationSecretsMappingFields,
  [SecretRotation.OktaClientSecret]: OktaClientSecretRotationSecretsMappingFields,
  [SecretRotation.RedisCredentials]: RedisCredentialsRotationSecretsMappingFields,
  [SecretRotation.MongoDBCredentials]: SqlCredentialsRotationSecretsMappingFields,
  [SecretRotation.DatabricksServicePrincipalSecret]:
    DatabricksServicePrincipalSecretRotationSecretsMappingFields,
  [SecretRotation.UnixLinuxLocalAccount]: UnixLinuxLocalAccountRotationSecretsMappingFields,
  [SecretRotation.DbtServiceToken]: DbtServiceTokenRotationSecretsMappingFields,
  [SecretRotation.WindowsLocalAccount]: WindowsLocalAccountRotationSecretsMappingFields,
  [SecretRotation.OpenRouterApiKey]: OpenRouterApiKeyRotationSecretsMappingFields,
  [SecretRotation.LiteLLMApiKey]: LiteLLMApiKeyRotationSecretsMappingFields,
  [SecretRotation.OpenAIServiceAccount]: OpenAIServiceAccountRotationSecretsMappingFields,
  [SecretRotation.HpIloLocalAccount]: HpIloRotationSecretsMappingFields,
  [SecretRotation.SupabaseApiKey]: SupabaseApiKeyRotationSecretsMappingFields,
  [SecretRotation.SalesforceOauthCredentials]:
    SalesforceOauthCredentialsRotationSecretsMappingFields,
  [SecretRotation.DatadogApplicationKeySecret]:
    DatadogApplicationKeySecretRotationSecretsMappingFields,
  [SecretRotation.DatadogApiKey]: DatadogApiKeyRotationSecretsMappingFields,
  [SecretRotation.ConvexAccessKey]: ConvexAccessKeyRotationSecretsMappingFields,
  [SecretRotation.FireworksApiKey]: FireworksApiKeyRotationSecretsMappingFields,
  [SecretRotation.SnowflakeUserKeyPair]: SnowflakeUserKeyPairRotationSecretsMappingFields,
  [SecretRotation.CloudflareApiToken]: CloudflareApiTokenRotationSecretsMappingFields,
  [SecretRotation.CloudflareR2AccessKey]: CloudflareR2AccessKeyRotationSecretsMappingFields,
  [SecretRotation.StripeApiKey]: StripeApiKeyRotationSecretsMappingFields,
  [SecretRotation.GcpServiceAccountKey]: GcpServiceAccountKeyRotationSecretsMappingFields,
  [SecretRotation.ClickHouseCredentials]: SqlCredentialsRotationSecretsMappingFields,
  [SecretRotation.GitLabServiceAccountToken]: GitLabTokenRotationSecretsMappingFields,
  [SecretRotation.GitLabGroupAccessToken]: GitLabTokenRotationSecretsMappingFields,
  [SecretRotation.HcpTerraformTeamToken]: HcpTerraformTeamTokenRotationSecretsMappingFields
};

export const SecretRotationV2SecretsMappingFields = () => {
  const { watch } = useFormContext<TSecretRotationV2Form>();

  const rotationType = watch("type");

  const Component = COMPONENT_MAP[rotationType];

  return (
    <div className="space-y-4">
      <Component />
    </div>
  );
};
