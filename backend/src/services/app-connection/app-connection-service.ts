import { Knex } from "knex";

import { ProjectType, TAppConnections } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import {
  getMissingGatewayMessage,
  TGatewayAttachService,
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TUniversalAuthService } from "@app/domains/platform/machine-identities/ce/module";
import {
  OrgPermission,
  OrgPermissionAppConnectionActions,
  OrgPermissionGatewayActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionAppConnectionActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { ValidateChefConnectionCredentialsSchema } from "@app/ee/services/app-connections/chef";
import { chefConnectionService } from "@app/ee/services/app-connections/chef/chef-connection-service";
import { ValidateOCIConnectionCredentialsSchema } from "@app/ee/services/app-connections/oci";
import { ociConnectionService } from "@app/ee/services/app-connections/oci/oci-connection-service";
import { ValidateOracleDBConnectionCredentialsSchema } from "@app/ee/services/app-connections/oracledb";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { crypto } from "@app/lib/crypto/cryptography";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, DatabaseError, NotFoundError } from "@app/lib/errors";
import { countOnPrimary, getResourceLimits, ResourceLimit } from "@app/lib/resource-limits";
import { DiscriminativePick } from "@app/lib/types";
import {
  addAppConnectionFederatedCredential,
  decryptAppConnection,
  decryptAppConnectionCredentials,
  encryptAppConnectionConfiguration,
  encryptAppConnectionCredentials,
  enterpriseAppCheck,
  getAppConnectionGatewayPoolFilter,
  getAppConnectionMethodName,
  isAppConnectionAllowedInProject,
  isGatewayAuthenticatedConnectionMethod,
  listAppConnectionOptions,
  PROJECT_TYPES_ENFORCING_APP_CONNECTION_TYPES,
  isGatewayRouteDifferent,
  requiresCredentialsOnGatewayChange,
  requiresGateway,
  TRANSITION_CONNECTION_CREDENTIALS_TO_PLATFORM,
  validateAppConnectionCredentials
} from "@app/services/app-connection/app-connection-fns";
import { TExternalCertificateAuthorityDALFactory } from "@app/services/certificate-authority/external-certificate-authority-dal";
import { TCertificateRequestDALFactory } from "@app/services/certificate-request/certificate-request-dal";
import { TGitHubAppDALFactory } from "@app/services/github-app/github-app-dal";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { ValidateOnePassConnectionCredentialsSchema } from "./1password";
import { onePassConnectionService } from "./1password/1password-connection-service";
import { ValidateADCSConnectionCredentialsSchema } from "./adcs/adcs-connection-schemas";
import { adcsConnectionService } from "./adcs/adcs-connection-service";
import { ValidateAnthropicConnectionCredentialsSchema } from "./anthropic";
import { anthropicConnectionService } from "./anthropic/anthropic-connection-service";
import { TAppConnectionDALFactory } from "./app-connection-dal";
import { AppConnection } from "./app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "./app-connection-maps";
import {
  TAppConnection,
  TAppConnectionConfig,
  TAppConnectionRaw,
  TAppConnectionScope,
  TCreateAppConnectionDTO,
  TGetAppConnectionByNameDTO,
  TUpdateAppConnectionDTO,
  TValidateAppConnectionCredentialsSchema,
  TValidateAppConnectionUsageByIdDTO
} from "./app-connection-types";
import { ValidateAuth0ConnectionCredentialsSchema } from "./auth0";
import { auth0ConnectionService } from "./auth0/auth0-connection-service";
import { ValidateAwsConnectionCredentialsSchema } from "./aws";
import { awsConnectionService } from "./aws/aws-connection-service";
import { ValidateAzureADCSConnectionCredentialsSchema } from "./azure-adcs/azure-adcs-connection-schemas";
import { azureAdcsConnectionService } from "./azure-adcs/azure-adcs-connection-service";
import { ValidateAzureAppConfigurationConnectionCredentialsSchema } from "./azure-app-configuration";
import { ValidateAzureBlobStorageConnectionCredentialsSchema } from "./azure-blob-storage";
import { ValidateAzureClientSecretsConnectionCredentialsSchema } from "./azure-client-secrets";
import { azureClientSecretsConnectionService } from "./azure-client-secrets/azure-client-secrets-service";
import { ValidateAzureDevOpsConnectionCredentialsSchema } from "./azure-devops/azure-devops-schemas";
import { azureDevOpsConnectionService } from "./azure-devops/azure-devops-service";
import { ValidateAzureDnsConnectionCredentialsSchema } from "./azure-dns/azure-dns-connection-schema";
import { azureDnsConnectionService } from "./azure-dns/azure-dns-connection-service";
import { ValidateAzureEntraIdConnectionCredentialsSchema } from "./azure-entra-id";
import { azureEntraIdConnectionService } from "./azure-entra-id/azure-entra-id-connection-service";
import { ValidateAzureKeyVaultConnectionCredentialsSchema } from "./azure-key-vault";
import { ValidateBitbucketConnectionCredentialsSchema } from "./bitbucket";
import { bitbucketConnectionService } from "./bitbucket/bitbucket-connection-service";
import { ValidateBuildkiteConnectionCredentialsSchema } from "./buildkite";
import { buildkiteConnectionService } from "./buildkite/buildkite-connection-service";
import { ValidateCamundaConnectionCredentialsSchema } from "./camunda";
import { camundaConnectionService } from "./camunda/camunda-connection-service";
import { ValidateChecklyConnectionCredentialsSchema } from "./checkly";
import { checklyConnectionService } from "./checkly/checkly-connection-service";
import { ValidateCircleCIConnectionCredentialsSchema } from "./circleci";
import { circleciConnectionService } from "./circleci/circleci-connection-service";
import { ValidateClickHouseConnectionCredentialsSchema } from "./clickhouse";
import { ValidateCloud66ConnectionCredentialsSchema } from "./cloud-66";
import { cloud66ConnectionService } from "./cloud-66/cloud-66-connection-service";
import { ValidateCloudflareConnectionCredentialsSchema } from "./cloudflare/cloudflare-connection-schema";
import { cloudflareConnectionService } from "./cloudflare/cloudflare-connection-service";
import { ValidateConvexConnectionCredentialsSchema } from "./convex";
import { convexConnectionService } from "./convex/convex-connection-service";
import { ValidateCoolifyConnectionCredentialsSchema } from "./coolify";
import { coolifyConnectionService } from "./coolify/coolify-connection-service";
import { TAppConnectionCredentialRotationServiceFactory } from "./credential-rotation";
import { ValidateDatabricksConnectionCredentialsSchema } from "./databricks";
import { databricksConnectionService } from "./databricks/databricks-connection-service";
import { ValidateDatadogConnectionCredentialsSchema } from "./datadog";
import { datadogConnectionService } from "./datadog/datadog-connection-service";
import { ValidateDaytonaConnectionCredentialsSchema } from "./daytona";
import { ValidateDbtConnectionCredentialsSchema } from "./dbt";
import { dbtConnectionService } from "./dbt/dbt-connection-service";
import { ValidateDevinConnectionCredentialsSchema } from "./devin";
import { ValidateDigiCertConnectionCredentialsSchema } from "./digicert/digicert-connection-schemas";
import { digicertConnectionService } from "./digicert/digicert-connection-service";
import { ValidateDigitalOceanConnectionCredentialsSchema } from "./digital-ocean";
import { digitalOceanAppPlatformConnectionService } from "./digital-ocean/digital-ocean-connection-service";
import { ValidateDNSMadeEasyConnectionCredentialsSchema } from "./dns-made-easy/dns-made-easy-connection-schema";
import { dnsMadeEasyConnectionService } from "./dns-made-easy/dns-made-easy-connection-service";
import { ValidateDopplerConnectionCredentialsSchema } from "./doppler/doppler-connection-schema";
import { dopplerConnectionService } from "./doppler/doppler-connection-service";
import { ValidateExternalInfisicalConnectionCredentialsSchema } from "./external-infisical";
import { externalInfisicalConnectionService } from "./external-infisical/external-infisical-connection-service";
import { ValidateF5BigIpConnectionCredentialsSchema } from "./f5-big-ip";
import { ValidateFireworksConnectionCredentialsSchema } from "./fireworks";
import { fireworksConnectionService } from "./fireworks/fireworks-connection-service";
import { ValidateFlyioConnectionCredentialsSchema } from "./flyio";
import { flyioConnectionService } from "./flyio/flyio-connection-service";
import { ValidateGcpConnectionCredentialsSchema } from "./gcp";
import { gcpConnectionService } from "./gcp/gcp-connection-service";
import { GitHubConnectionMethod, ValidateGitHubConnectionCredentialsSchema } from "./github";
import { ValidateGitHubIacConnectionCredentialsSchema } from "./github-iac";
import { githubIacConnectionService } from "./github-iac/github-iac-connection-service";
import { ValidateGitHubRadarConnectionCredentialsSchema } from "./github-radar";
import { githubRadarConnectionService } from "./github-radar/github-radar-connection-service";
import { githubConnectionService } from "./github/github-connection-service";
import { ValidateGitLabConnectionCredentialsSchema } from "./gitlab";
import { gitlabConnectionService } from "./gitlab/gitlab-connection-service";
import { ValidateGoDaddyConnectionCredentialsSchema } from "./godaddy/godaddy-connection-schemas";
import { ValidateHasuraCloudConnectionCredentialsSchema } from "./hasura-cloud";
import { hasuraCloudConnectionService } from "./hasura-cloud/hasura-cloud-connection-service";
import { ValidateHCVaultConnectionCredentialsSchema } from "./hc-vault";
import { hcVaultConnectionService } from "./hc-vault/hc-vault-connection-service";
import { ValidateHerokuConnectionCredentialsSchema } from "./heroku";
import { herokuConnectionService } from "./heroku/heroku-connection-service";
import { ValidateHumanitecConnectionCredentialsSchema } from "./humanitec";
import { humanitecConnectionService } from "./humanitec/humanitec-connection-service";
import { ValidateImpervaConnectionCredentialsSchema } from "./imperva";
import { impervaConnectionService } from "./imperva/imperva-connection-service";
import { ValidateIncidentIoConnectionCredentialsSchema } from "./incident-io";
import { ValidateJenkinsConnectionCredentialsSchema } from "./jenkins";
import { jenkinsConnectionService } from "./jenkins/jenkins-connection-service";
import { ValidateJiraConnectionCredentialsSchema } from "./jira";
import { ValidateKeeperConnectionCredentialsSchema } from "./keeper";
import { keeperConnectionService } from "./keeper/keeper-connection-service";
import { ValidateKempLoadMasterConnectionCredentialsSchema } from "./kemp-loadmaster";
import { kempLoadMasterConnectionService } from "./kemp-loadmaster/kemp-loadmaster-connection-service";
import { ValidateKubernetesConnectionCredentialsSchema } from "./kubernetes";
import { ValidateLaravelForgeConnectionCredentialsSchema } from "./laravel-forge";
import { laravelForgeConnectionService } from "./laravel-forge/laravel-forge-connection-service";
import { ValidateLdapConnectionCredentialsSchema } from "./ldap";
import { ldapConnectionService } from "./ldap/ldap-connection-service";
import { ValidateLinearConnectionCredentialsSchema } from "./linear";
import { ValidateLiteLLMConnectionCredentialsSchema } from "./litellm";
import { liteLLMConnectionService } from "./litellm/litellm-connection-service";
import { ValidateMicrosoftIntuneConnectionCredentialsSchema } from "./microsoft-intune";
import { ValidateMongoDBConnectionCredentialsSchema } from "./mongodb";
import { ValidateMsSqlConnectionCredentialsSchema } from "./mssql";
import { ValidateMySqlConnectionCredentialsSchema } from "./mysql";
import { ValidateNetlifyConnectionCredentialsSchema } from "./netlify";
import { netlifyConnectionService } from "./netlify/netlify-connection-service";
import { ValidateNetScalerConnectionCredentialsSchema } from "./netscaler";
import { ValidateNorthflankConnectionCredentialsSchema } from "./northflank";
import { northflankConnectionService } from "./northflank/northflank-connection-service";
import {
  nutanixPrismCentralConnectionService,
  ValidateNutanixPrismCentralConnectionCredentialsSchema
} from "./nutanix-prism-central";
import { ValidateOctopusDeployConnectionCredentialsSchema } from "./octopus-deploy";
import { octopusDeployConnectionService } from "./octopus-deploy/octopus-deploy-connection-service";
import { ValidateOktaConnectionCredentialsSchema } from "./okta";
import { oktaConnectionService } from "./okta/okta-connection-service";
import { ValidateOnaConnectionCredentialsSchema } from "./ona";
import { onaConnectionService } from "./ona/ona-connection-service";
import { ValidateOpenRouterConnectionCredentialsSchema } from "./open-router";
import { openRouterConnectionService } from "./open-router/open-router-connection-service";
import { ValidateOpenAIConnectionCredentialsSchema } from "./openai";
import { openaiConnectionService } from "./openai/openai-connection-service";
import { ValidateOvhConnectionCredentialsSchema } from "./ovh";
import {
  paloAltoNetworksConnectionService,
  ValidatePaloAltoNetworksConnectionCredentialsSchema
} from "./palo-alto-networks";
import { ValidatePortainerConnectionCredentialsSchema } from "./portainer";
import { portainerConnectionService } from "./portainer/portainer-connection-service";
import { ValidatePostgresConnectionCredentialsSchema } from "./postgres";
import { powerDnsConnectionService, ValidatePowerDnsConnectionCredentialsSchema } from "./powerdns";
import { ValidateQoveryConnectionCredentialsSchema } from "./qovery";
import { qoveryConnectionService } from "./qovery/qovery-connection-service";
import { ValidateRailwayConnectionCredentialsSchema } from "./railway";
import { railwayConnectionService } from "./railway/railway-connection-service";
import { ValidateRedfishConnectionCredentialsSchema } from "./redfish";
import { ValidateRedisConnectionCredentialsSchema } from "./redis";
import { ValidateRenderConnectionCredentialsSchema } from "./render/render-connection-schema";
import { renderConnectionService } from "./render/render-connection-service";
import { ValidateRfc2136ConnectionCredentialsSchema } from "./rfc2136";
import { ValidateRundeckConnectionCredentialsSchema } from "./rundeck";
import { rundeckConnectionService } from "./rundeck/rundeck-connection-service";
import { ValidateS3CompatibleConnectionCredentialsSchema } from "./s3-compatible";
import { ValidateSalesforceConnectionCredentialsSchema } from "./salesforce";
import { salesforceConnectionService } from "./salesforce/salesforce-connection-service";
import { ValidateSentinelOneConnectionCredentialsSchema } from "./sentinelone";
import { ValidateServiceNowConnectionCredentialsSchema } from "./servicenow";
import { ValidateSmbConnectionCredentialsSchema } from "./smb";
import { ValidateSnowflakeConnectionCredentialsSchema } from "./snowflake";
import { snowflakeConnectionService } from "./snowflake/snowflake-connection-service";
import { ValidateSpaceliftConnectionCredentialsSchema } from "./spacelift";
import { spaceliftConnectionService } from "./spacelift/spacelift-connection-service";
import { ValidateSshConnectionCredentialsSchema } from "./ssh";
import { ValidateStripeConnectionCredentialsSchema } from "./stripe";
import { ValidateSupabaseConnectionCredentialsSchema } from "./supabase";
import { supabaseConnectionService } from "./supabase/supabase-connection-service";
import { ValidateTeamCityConnectionCredentialsSchema } from "./teamcity";
import { teamcityConnectionService } from "./teamcity/teamcity-connection-service";
import { ValidateTerraformCloudConnectionCredentialsSchema } from "./terraform-cloud";
import { terraformCloudConnectionService } from "./terraform-cloud/terraform-cloud-connection-service";
import { ValidateTravisCIConnectionCredentialsSchema } from "./travis-ci";
import { travisCIConnectionService } from "./travis-ci/travis-ci-connection-service";
import { ValidateTriggerDevConnectionCredentialsSchema } from "./trigger-dev";
import { triggerDevConnectionService } from "./trigger-dev/trigger-dev-connection-service";
import { ValidateUltraDNSConnectionCredentialsSchema } from "./ultradns/ultradns-connection-schema";
import { ultraDNSConnectionService } from "./ultradns/ultradns-connection-service";
import { ValidateVenafiTppConnectionCredentialsSchema } from "./venafi-tpp/venafi-tpp-connection-schemas";
import { ValidateVenafiConnectionCredentialsSchema } from "./venafi/venafi-connection-schema";
import { venafiConnectionService } from "./venafi/venafi-connection-service";
import { ValidateVercelConnectionCredentialsSchema } from "./vercel";
import { vercelConnectionService } from "./vercel/vercel-connection-service";
import { ValidateWindmillConnectionCredentialsSchema } from "./windmill";
import { windmillConnectionService } from "./windmill/windmill-connection-service";
import { ValidateWinRMConnectionCredentialsSchema } from "./winrm/winrm-connection-schemas";
import { ValidateZabbixConnectionCredentialsSchema } from "./zabbix";
import { zabbixConnectionService } from "./zabbix/zabbix-connection-service";
import { ValidateZeroSslConnectionCredentialsSchema } from "./zerossl/zerossl-connection-schemas";

export type TAppConnectionServiceFactoryDep = {
  appConnectionDAL: TAppConnectionDALFactory;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  licenseService: TLicenseService;
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById" | "getGatewayById">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId" | "runWithPoolFailover">;
  gatewayAttachService: Pick<
    TGatewayAttachService,
    "resolveAttachableGatewayFromPool" | "assertIndividualGatewayAllowed"
  >;
  projectDAL: Pick<TProjectDALFactory, "findProjectById">;
  appConnectionCredentialRotationService: TAppConnectionCredentialRotationServiceFactory;
  universalAuthService: Pick<TUniversalAuthService, "clientIdExists">;
  gitHubAppDAL: Pick<TGitHubAppDALFactory, "findOne" | "upsertConnectionLink">;
  externalCertificateAuthorityDAL: Pick<
    TExternalCertificateAuthorityDALFactory,
    "hasExternalCaLinkingDnsZoneConnection"
  >;
  certificateRequestDAL: Pick<TCertificateRequestDALFactory, "findPendingIdsWithDcvRecordsOnConnection">;
  keyStore: Pick<
    TKeyStoreFactory,
    "setItemWithExpiryNX" | "deleteItem" | "getItem" | "setItemWithExpiry" | "acquireLock"
  >;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
};

export type TAppConnectionServiceFactory = ReturnType<typeof appConnectionServiceFactory>;

const PENDING_DCV_REQUESTS_SHOWN = 3;

const VALIDATE_APP_CONNECTION_CREDENTIALS_MAP: Record<AppConnection, TValidateAppConnectionCredentialsSchema> = {
  [AppConnection.AWS]: ValidateAwsConnectionCredentialsSchema,
  [AppConnection.GitHub]: ValidateGitHubConnectionCredentialsSchema,
  [AppConnection.GitHubRadar]: ValidateGitHubRadarConnectionCredentialsSchema,
  [AppConnection.GitHubIac]: ValidateGitHubIacConnectionCredentialsSchema,
  [AppConnection.GCP]: ValidateGcpConnectionCredentialsSchema,
  [AppConnection.AzureKeyVault]: ValidateAzureKeyVaultConnectionCredentialsSchema,
  [AppConnection.AzureAppConfiguration]: ValidateAzureAppConfigurationConnectionCredentialsSchema,
  [AppConnection.AzureDevOps]: ValidateAzureDevOpsConnectionCredentialsSchema,
  [AppConnection.AzureADCS]: ValidateAzureADCSConnectionCredentialsSchema,
  [AppConnection.ADCS]: ValidateADCSConnectionCredentialsSchema,
  [AppConnection.WinRM]: ValidateWinRMConnectionCredentialsSchema,
  [AppConnection.Databricks]: ValidateDatabricksConnectionCredentialsSchema,
  [AppConnection.Humanitec]: ValidateHumanitecConnectionCredentialsSchema,
  [AppConnection.TerraformCloud]: ValidateTerraformCloudConnectionCredentialsSchema,
  [AppConnection.Vercel]: ValidateVercelConnectionCredentialsSchema,
  [AppConnection.Postgres]: ValidatePostgresConnectionCredentialsSchema,
  [AppConnection.MsSql]: ValidateMsSqlConnectionCredentialsSchema,
  [AppConnection.MySql]: ValidateMySqlConnectionCredentialsSchema,
  [AppConnection.Camunda]: ValidateCamundaConnectionCredentialsSchema,
  [AppConnection.AzureClientSecrets]: ValidateAzureClientSecretsConnectionCredentialsSchema,
  [AppConnection.Windmill]: ValidateWindmillConnectionCredentialsSchema,
  [AppConnection.Auth0]: ValidateAuth0ConnectionCredentialsSchema,
  [AppConnection.HCVault]: ValidateHCVaultConnectionCredentialsSchema,
  [AppConnection.LDAP]: ValidateLdapConnectionCredentialsSchema,
  [AppConnection.TeamCity]: ValidateTeamCityConnectionCredentialsSchema,
  [AppConnection.OCI]: ValidateOCIConnectionCredentialsSchema,
  [AppConnection.OracleDB]: ValidateOracleDBConnectionCredentialsSchema,
  [AppConnection.OnePass]: ValidateOnePassConnectionCredentialsSchema,
  [AppConnection.Heroku]: ValidateHerokuConnectionCredentialsSchema,
  [AppConnection.HasuraCloud]: ValidateHasuraCloudConnectionCredentialsSchema,
  [AppConnection.Render]: ValidateRenderConnectionCredentialsSchema,
  [AppConnection.LaravelForge]: ValidateLaravelForgeConnectionCredentialsSchema,
  [AppConnection.Flyio]: ValidateFlyioConnectionCredentialsSchema,
  [AppConnection.TriggerDev]: ValidateTriggerDevConnectionCredentialsSchema,
  [AppConnection.GitLab]: ValidateGitLabConnectionCredentialsSchema,
  [AppConnection.Cloudflare]: ValidateCloudflareConnectionCredentialsSchema,
  [AppConnection.DNSMadeEasy]: ValidateDNSMadeEasyConnectionCredentialsSchema,
  [AppConnection.UltraDNS]: ValidateUltraDNSConnectionCredentialsSchema,
  [AppConnection.AzureDNS]: ValidateAzureDnsConnectionCredentialsSchema,
  [AppConnection.Zabbix]: ValidateZabbixConnectionCredentialsSchema,
  [AppConnection.Railway]: ValidateRailwayConnectionCredentialsSchema,
  [AppConnection.Bitbucket]: ValidateBitbucketConnectionCredentialsSchema,
  [AppConnection.Checkly]: ValidateChecklyConnectionCredentialsSchema,
  [AppConnection.Supabase]: ValidateSupabaseConnectionCredentialsSchema,
  [AppConnection.DigitalOcean]: ValidateDigitalOceanConnectionCredentialsSchema,
  [AppConnection.Netlify]: ValidateNetlifyConnectionCredentialsSchema,
  [AppConnection.Northflank]: ValidateNorthflankConnectionCredentialsSchema,
  [AppConnection.Okta]: ValidateOktaConnectionCredentialsSchema,
  [AppConnection.OpenRouter]: ValidateOpenRouterConnectionCredentialsSchema,
  [AppConnection.OpenAI]: ValidateOpenAIConnectionCredentialsSchema,
  [AppConnection.Redis]: ValidateRedisConnectionCredentialsSchema,
  [AppConnection.MongoDB]: ValidateMongoDBConnectionCredentialsSchema,
  [AppConnection.Chef]: ValidateChefConnectionCredentialsSchema,
  [AppConnection.OctopusDeploy]: ValidateOctopusDeployConnectionCredentialsSchema,
  [AppConnection.SSH]: ValidateSshConnectionCredentialsSchema,
  [AppConnection.Dbt]: ValidateDbtConnectionCredentialsSchema,
  [AppConnection.SMB]: ValidateSmbConnectionCredentialsSchema,
  [AppConnection.CircleCI]: ValidateCircleCIConnectionCredentialsSchema,
  [AppConnection.Cloud66]: ValidateCloud66ConnectionCredentialsSchema,
  [AppConnection.AzureEntraId]: ValidateAzureEntraIdConnectionCredentialsSchema,
  [AppConnection.MicrosoftIntune]: ValidateMicrosoftIntuneConnectionCredentialsSchema,
  [AppConnection.Venafi]: ValidateVenafiConnectionCredentialsSchema,
  [AppConnection.VenafiTpp]: ValidateVenafiTppConnectionCredentialsSchema,
  [AppConnection.ExternalInfisical]: ValidateExternalInfisicalConnectionCredentialsSchema,
  [AppConnection.Doppler]: ValidateDopplerConnectionCredentialsSchema,
  [AppConnection.NetScaler]: ValidateNetScalerConnectionCredentialsSchema,
  [AppConnection.PaloAltoNetworks]: ValidatePaloAltoNetworksConnectionCredentialsSchema,
  [AppConnection.KempLoadMaster]: ValidateKempLoadMasterConnectionCredentialsSchema,
  [AppConnection.Imperva]: ValidateImpervaConnectionCredentialsSchema,
  [AppConnection.Anthropic]: ValidateAnthropicConnectionCredentialsSchema,
  [AppConnection.OVH]: ValidateOvhConnectionCredentialsSchema,
  [AppConnection.Devin]: ValidateDevinConnectionCredentialsSchema,
  [AppConnection.Ona]: ValidateOnaConnectionCredentialsSchema,
  [AppConnection.DigiCert]: ValidateDigiCertConnectionCredentialsSchema,
  [AppConnection.GoDaddy]: ValidateGoDaddyConnectionCredentialsSchema,
  [AppConnection.ZeroSSL]: ValidateZeroSslConnectionCredentialsSchema,
  [AppConnection.TravisCI]: ValidateTravisCIConnectionCredentialsSchema,
  [AppConnection.Salesforce]: ValidateSalesforceConnectionCredentialsSchema,
  [AppConnection.Snowflake]: ValidateSnowflakeConnectionCredentialsSchema,
  [AppConnection.Datadog]: ValidateDatadogConnectionCredentialsSchema,
  [AppConnection.F5BigIp]: ValidateF5BigIpConnectionCredentialsSchema,
  [AppConnection.Convex]: ValidateConvexConnectionCredentialsSchema,
  [AppConnection.Rundeck]: ValidateRundeckConnectionCredentialsSchema,
  [AppConnection.Portainer]: ValidatePortainerConnectionCredentialsSchema,
  [AppConnection.Jenkins]: ValidateJenkinsConnectionCredentialsSchema,
  [AppConnection.Coolify]: ValidateCoolifyConnectionCredentialsSchema,
  [AppConnection.Buildkite]: ValidateBuildkiteConnectionCredentialsSchema,
  [AppConnection.Qovery]: ValidateQoveryConnectionCredentialsSchema,
  [AppConnection.LiteLLM]: ValidateLiteLLMConnectionCredentialsSchema,
  [AppConnection.Fireworks]: ValidateFireworksConnectionCredentialsSchema,
  [AppConnection.NutanixPrismCentral]: ValidateNutanixPrismCentralConnectionCredentialsSchema,
  [AppConnection.PowerDns]: ValidatePowerDnsConnectionCredentialsSchema,
  [AppConnection.Spacelift]: ValidateSpaceliftConnectionCredentialsSchema,
  [AppConnection.Daytona]: ValidateDaytonaConnectionCredentialsSchema,
  [AppConnection.Stripe]: ValidateStripeConnectionCredentialsSchema,
  [AppConnection.Keeper]: ValidateKeeperConnectionCredentialsSchema,
  [AppConnection.Redfish]: ValidateRedfishConnectionCredentialsSchema,
  [AppConnection.ServiceNow]: ValidateServiceNowConnectionCredentialsSchema,
  [AppConnection.S3Compatible]: ValidateS3CompatibleConnectionCredentialsSchema,
  [AppConnection.AzureBlobStorage]: ValidateAzureBlobStorageConnectionCredentialsSchema,
  [AppConnection.Jira]: ValidateJiraConnectionCredentialsSchema,
  [AppConnection.ClickHouse]: ValidateClickHouseConnectionCredentialsSchema,
  [AppConnection.IncidentIo]: ValidateIncidentIoConnectionCredentialsSchema,
  [AppConnection.SentinelOne]: ValidateSentinelOneConnectionCredentialsSchema,
  [AppConnection.Linear]: ValidateLinearConnectionCredentialsSchema,
  [AppConnection.Rfc2136]: ValidateRfc2136ConnectionCredentialsSchema,
  [AppConnection.Kubernetes]: ValidateKubernetesConnectionCredentialsSchema
};

export const appConnectionServiceFactory = ({
  appConnectionDAL,
  orgPermissionService,
  projectPermissionService,
  kmsDataKeyService,
  instanceConfigService,
  licenseService,
  gatewayConnectionService,
  gatewayReadService,
  gatewayRoutingService,
  gatewayAttachService,
  projectDAL,
  appConnectionCredentialRotationService,
  universalAuthService,
  gitHubAppDAL,
  externalCertificateAuthorityDAL,
  certificateRequestDAL,
  keyStore,
  oidcIssuerService
}: TAppConnectionServiceFactoryDep) => {
  const listAppConnections = async (actor: TActorContext, app?: AppConnection, projectId?: string) => {
    let appConnections: TAppConnections[];

    if (projectId) {
      const permission = await projectPermissionService.getProjectPermission({ actor, projectId });

      permission.assert({
        action: ProjectPermissionAppConnectionActions.Read,
        subject: ProjectPermissionSub.AppConnections
      });

      appConnections = (
        await appConnectionDAL.findWithProjectDetails({
          projectId,
          ...(app ? { app } : {})
        })
      ).filter((appConnection) =>
        permission.can({
          action: ProjectPermissionAppConnectionActions.Read,
          subject: ProjectPermissionSub.AppConnections,
          fields: { connectionId: appConnection.id }
        })
      );
    } else {
      const permission = await orgPermissionService.getOrgPermission({ actor });

      permission.assert({
        action: OrgPermissionAppConnectionActions.Read,
        subject: OrgPermissionSubjects.AppConnections
      });

      appConnections = (
        await appConnectionDAL.findWithProjectDetails({
          orgId: actor.org.id,
          ...(app ? { app } : {})
        })
      ).filter((appConnection) =>
        permission.can({
          action: OrgPermissionAppConnectionActions.Read,
          subject: OrgPermissionSubjects.AppConnections,
          fields: { connectionId: appConnection.id }
        })
      );
    }

    const decryptedAppConnections = await Promise.all(
      appConnections
        .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
        .map((appConnection) => decryptAppConnection(appConnection, kmsDataKeyService))
    );

    return decryptedAppConnections.map(addAppConnectionFederatedCredential);
  };

  const findAppConnectionById = async (
    app: AppConnection,
    connectionId: string,
    actor: TActorContext,
    scope?: TAppConnectionScope
  ) => {
    const appConnection = await appConnectionDAL.findById(connectionId);

    // Checked before any permission or app check, so a connection outside the scope reads exactly like a missing one.
    if (
      !appConnection ||
      appConnection.orgId !== actor.org.id ||
      (scope && appConnection.projectId !== scope.projectId)
    )
      throw new NotFoundError({ message: `Could not find App Connection with ID ${connectionId}` });

    if (appConnection.projectId) {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId: appConnection.projectId
      });

      permission.assert({
        action: ProjectPermissionAppConnectionActions.Read,
        subject: ProjectPermissionSub.AppConnections,
        fields: { connectionId }
      });
    } else {
      const permission = await orgPermissionService.getOrgPermission({ actor, orgId: appConnection.orgId });

      permission.assert({
        action: OrgPermissionAppConnectionActions.Read,
        subject: OrgPermissionSubjects.AppConnections,
        fields: { connectionId }
      });
    }

    if (appConnection.app !== app)
      throw new BadRequestError({ message: `App Connection with ID ${connectionId} is not for App "${app}"` });

    return addAppConnectionFederatedCredential(await decryptAppConnection(appConnection, kmsDataKeyService));
  };

  const findAppConnectionByName = async (
    app: AppConnection,
    { connectionName, projectId }: TGetAppConnectionByNameDTO,
    actor: TActorContext
  ) => {
    const appConnection = await appConnectionDAL.findOne({
      name: connectionName,
      ...(projectId ? { projectId } : { orgId: actor.org.id, projectId: null })
    });

    if (!appConnection)
      throw new NotFoundError({
        message: `Could not find App Connection with name ${connectionName} in ${projectId ? "project" : "organization"} scope.`
      });

    if (appConnection.projectId) {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId: appConnection.projectId
      });

      permission.assert({
        action: ProjectPermissionAppConnectionActions.Read,
        subject: ProjectPermissionSub.AppConnections,
        fields: { connectionId: appConnection.id }
      });
    } else {
      const permission = await orgPermissionService.getOrgPermission({ actor, orgId: appConnection.orgId });

      permission.assert({
        action: OrgPermissionAppConnectionActions.Read,
        subject: OrgPermissionSubjects.AppConnections,
        fields: { connectionId: appConnection.id }
      });
    }

    if (appConnection.app !== app)
      throw new BadRequestError({ message: `App Connection with name ${connectionName} is not for App "${app}"` });

    return addAppConnectionFederatedCredential(await decryptAppConnection(appConnection, kmsDataKeyService));
  };

  // In project scope, an org-managed GitHub App can only be referenced by actors who can also
  // connect org-level app connections — everyone else is limited to the project's own apps and
  // the shared instance app.
  const checkGitHubAppScopeAccess = async (gitHubAppId: string, orgId: string, orgPermission: OrgPermission) => {
    const gitHubApp = await gitHubAppDAL.findOne({ id: gitHubAppId, orgId });
    if (gitHubApp && !gitHubApp.projectId) {
      orgPermission.assert({
        action: OrgPermissionAppConnectionActions.Connect,
        subject: OrgPermissionSubjects.AppConnections
      });
    }
  };

  const createAppConnection = async (
    {
      method,
      app,
      credentials,
      configuration,
      gatewayId,
      gatewayPoolId,
      projectId,
      rotation,
      isAutoRotationEnabled,
      ...params
    }: TCreateAppConnectionDTO,
    actor: TActorContext
  ) => {
    if (gatewayId && gatewayPoolId) {
      throw new BadRequestError({ message: "Cannot specify both a gateway and a gateway pool" });
    }

    if (requiresGateway(app, method) && !gatewayId && !gatewayPoolId) {
      throw new BadRequestError({
        message: isGatewayAuthenticatedConnectionMethod(app, method)
          ? `${APP_CONNECTION_NAME_MAP[app]} Connections that use the ${getAppConnectionMethodName(method)} method authenticate as their gateway. Set gatewayId or gatewayPoolId.`
          : `${APP_CONNECTION_NAME_MAP[app]} Connections need a gateway to reach the service they connect to. Set gatewayId or gatewayPoolId to a gateway that can reach it.`
      });
    }

    const orgPermission = await orgPermissionService.getOrgPermission({ actor });

    const project = projectId ? await projectDAL.findProjectById(projectId) : null;

    if (projectId) {
      if (!project) throw new BadRequestError({ message: `Could not find project with ID ${projectId}` });

      const permission = await projectPermissionService.getProjectPermission({ actor, projectId });

      permission.assert({
        action: ProjectPermissionAppConnectionActions.Create,
        subject: ProjectPermissionSub.AppConnections
      });

      if (
        PROJECT_TYPES_ENFORCING_APP_CONNECTION_TYPES.includes(project.type as ProjectType) &&
        !isAppConnectionAllowedInProject(app, project.type as ProjectType)
      ) {
        const supported = (await listAppConnectionOptions(instanceConfigService, project.type as ProjectType)).map(
          (option) => option.name
        );
        throw new BadRequestError({
          message: `${APP_CONNECTION_NAME_MAP[app]} Connections can't be used in this project. It supports: ${supported.join(", ")}.`
        });
      }
    } else {
      orgPermission.assert({
        action: OrgPermissionAppConnectionActions.Create,
        subject: OrgPermissionSubjects.AppConnections
      });
    }

    if (gatewayId) {
      const plan = await licenseService.getPlan(actor.org.id);
      if (!plan.has(PlanFeature.Gateway)) {
        throw new BadRequestError({
          message:
            "Your current plan does not support gateway usage with app connections. Please upgrade your plan or contact Infisical Sales for assistance."
        });
      }

      orgPermission.assert({
        action: OrgPermissionGatewayActions.AttachGateways,
        subject: OrgPermissionSubjects.Gateway
      });

      const gatewayV2 = await gatewayReadService.findGatewayById({ gatewayId, orgId: actor.org.id });
      if (!gatewayV2) {
        throw new NotFoundError({ message: getMissingGatewayMessage(gatewayId) });
      }

      await gatewayAttachService.assertIndividualGatewayAllowed({ orgId: actor.org.id, gatewayId });
    }

    if (gatewayPoolId) {
      await gatewayAttachService.resolveAttachableGatewayFromPool({
        poolId: gatewayPoolId,
        orgId: actor.org.id,
        actor
      });
    }

    await enterpriseAppCheck(
      licenseService,
      app,
      actor.org.id,
      "Failed to create app connection due to plan restriction. Upgrade plan to access enterprise app connections."
    );

    if (app === AppConnection.GitHub && method === GitHubConnectionMethod.App && projectId) {
      const { gitHubAppId } = credentials as { gitHubAppId?: string | null };
      if (gitHubAppId) {
        await checkGitHubAppScopeAccess(gitHubAppId, actor.org.id, orgPermission);
      }
    }

    // Before validation: platform-managed creds create something at the provider, and a refusal later would orphan it.
    const resourceLimits = await getResourceLimits(licenseService, actor.org.id);
    if (resourceLimits.max(ResourceLimit.AppConnectionsPerOrg) !== null) {
      resourceLimits.assertWithin({
        limit: ResourceLimit.AppConnectionsPerOrg,
        used: await countOnPrimary(appConnectionDAL, (tx) => appConnectionDAL.countInOrgTree(actor.org.rootOrgId, tx)),
        describe: (max) =>
          `Your organization and its sub-organizations already have the maximum of ${max} app connections. Delete app connections you no longer use before creating another.`
      });
    }

    const runValidation = (validationGatewayId: string | null | undefined) =>
      validateAppConnectionCredentials(
        {
          app,
          credentials,
          method,
          orgId: actor.org.id,
          projectId,
          version: 2,
          gatewayId: validationGatewayId,
          projectType: project?.type
        } as TAppConnectionConfig,
        gatewayConnectionService,
        gatewayReadService,
        {
          universalAuthService,
          gitHubAppDAL,
          kmsDataKeyService,
          instanceConfigService,
          keyStore,
          oidcIssuerService,
          actorId: actor.principal.id
        }
      );

    // Validation only dials the target and reads back, so retrying it on another member is safe.
    let validationGatewayId: string | null | undefined = gatewayId;
    let validatedCredentials: Awaited<ReturnType<typeof runValidation>>;
    if (gatewayPoolId) {
      const outcome = await gatewayRoutingService.runWithPoolFailover(
        { poolId: gatewayPoolId, ...getAppConnectionGatewayPoolFilter(app, method) },
        runValidation
      );
      validatedCredentials = outcome.result;
      validationGatewayId = outcome.gatewayId;
    } else {
      validatedCredentials = await runValidation(gatewayId);
    }

    // Revokes the credential the new rotation replaced, so it only runs after commit.
    let revokeReplacedCredential: (() => Promise<void>) | undefined;

    // A project or org's first use of its data key creates it under advisory locks. Inside the create transaction
    // those locks would be held through the rotation's call to the provider, so create the key first, on its own.
    if (isAutoRotationEnabled && rotation) {
      await kmsDataKeyService.createCipherPairWithDataKey(
        projectId
          ? { type: KmsDataKey.SecretManager, projectId }
          : { type: KmsDataKey.Organization, orgId: actor.org.id }
      );
    }

    try {
      const createConnection = async (connectionCredentials: TAppConnection["credentials"]) => {
        return appConnectionDAL.transaction(async (tx) => {
          const txDataKeyService = kmsDataKeyService.within(sealKnexTransaction(tx));

          const encryptedCredentials = await encryptAppConnectionCredentials({
            credentials: connectionCredentials,
            orgId: actor.org.id,
            kmsDataKeyService: txDataKeyService,
            projectId
          });

          const encryptedConfiguration = await encryptAppConnectionConfiguration({
            configuration,
            orgId: actor.org.id,
            kmsDataKeyService: txDataKeyService,
            projectId
          });

          const appConnection = await appConnectionDAL.create(
            {
              orgId: actor.org.id,
              encryptedCredentials,
              encryptedConfiguration,
              method,
              app,
              gatewayId: gatewayPoolId ? null : gatewayId,
              gatewayPoolId: gatewayPoolId ?? null,
              projectId,
              isAutoRotationEnabled,
              version: 2, // v1 (legacy) always used orgId as AWS ExternalId; v2 uses scope-based ID
              ...params
            },
            tx
          );

          if (isAutoRotationEnabled && rotation) {
            const createdRotation = await appConnectionCredentialRotationService.createRotation(
              {
                connectionId: appConnection.id,
                ...rotation
              },
              tx
            );
            revokeReplacedCredential = createdRotation.postCommitCallback;
          }

          // Which GitHub App the connection references is mirrored from the encrypted credentials
          // into github_app_connections so usage can be counted (and deletes blocked) without
          // decrypting, and so the FK rejects creates racing an app deletion.
          if (app === AppConnection.GitHub && method === GitHubConnectionMethod.App) {
            await gitHubAppDAL.upsertConnectionLink(
              {
                appConnectionId: appConnection.id,
                githubAppId: (connectionCredentials as { gitHubAppId?: string | null }).gitHubAppId ?? null
              },
              tx
            );
          }

          return appConnection;
        });
      };

      let connection: TAppConnectionRaw;

      if (params.isPlatformManagedCredentials) {
        connection = await TRANSITION_CONNECTION_CREDENTIALS_TO_PLATFORM[app](
          {
            app,
            orgId: actor.org.id,
            credentials: validatedCredentials,
            method,
            gatewayId: validationGatewayId
          } as TAppConnectionConfig,
          (platformCredentials) => createConnection(platformCredentials),
          gatewayConnectionService
        );
      } else {
        connection = await createConnection(validatedCredentials);
      }

      if (revokeReplacedCredential) await revokeReplacedCredential();

      return addAppConnectionFederatedCredential({
        ...connection,
        credentialsHash: crypto.nativeCrypto.createHash("sha256").update(connection.encryptedCredentials).digest("hex"),
        credentials: validatedCredentials,
        configuration
      } as TAppConnection);
    } catch (err) {
      if (err instanceof DatabaseError && (err.error as { code: string })?.code === DatabaseErrorCode.UniqueViolation) {
        throw new BadRequestError({ message: `An App Connection with the name "${params.name}" already exists` });
      }

      if (
        err instanceof DatabaseError &&
        (err.error as { code: string })?.code === DatabaseErrorCode.ForeignKeyViolation
      ) {
        // the github_app_connections link FK — the referenced GitHub App was deleted concurrently
        throw new BadRequestError({ message: "The selected GitHub App no longer exists. Please try again." });
      }

      throw err;
    }
  };

  const updateAppConnection = async (
    app: AppConnection,
    {
      connectionId,
      credentials,
      configuration,
      gatewayId,
      gatewayPoolId,
      isAutoRotationEnabled,
      rotation,
      ...params
    }: TUpdateAppConnectionDTO,
    actor: TActorContext,
    scope?: TAppConnectionScope
  ) => {
    if (gatewayId && gatewayPoolId) {
      throw new BadRequestError({ message: "Cannot specify both a gateway and a gateway pool" });
    }

    const appConnection = await appConnectionDAL.findById(connectionId);

    if (
      !appConnection ||
      appConnection.orgId !== actor.org.id ||
      (scope && appConnection.projectId !== scope.projectId)
    )
      throw new NotFoundError({ message: `Could not find App Connection with ID ${connectionId}` });

    await enterpriseAppCheck(
      licenseService,
      appConnection.app as AppConnection,
      actor.org.id,
      "Failed to update app connection due to plan restriction. Upgrade plan to access enterprise app connections."
    );

    const orgPermission = await orgPermissionService.getOrgPermission({ actor, orgId: appConnection.orgId });

    if (appConnection.projectId) {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId: appConnection.projectId
      });

      permission.assert({
        action: ProjectPermissionAppConnectionActions.Edit,
        subject: ProjectPermissionSub.AppConnections,
        fields: { connectionId }
      });
    } else {
      orgPermission.assert({
        action: OrgPermissionAppConnectionActions.Edit,
        subject: OrgPermissionSubjects.AppConnections,
        fields: { connectionId }
      });
    }

    if (appConnection.app !== app)
      throw new BadRequestError({ message: `App Connection with ID ${connectionId} is not for App "${app}"` });

    if (gatewayId !== undefined && gatewayId !== appConnection.gatewayId) {
      orgPermission.assert({
        action: OrgPermissionGatewayActions.AttachGateways,
        subject: OrgPermissionSubjects.Gateway
      });

      if (gatewayId) {
        const plan = await licenseService.getPlan(actor.org.id);
        if (!plan.has(PlanFeature.Gateway)) {
          throw new BadRequestError({
            message:
              "Your current plan does not support gateway usage with app connections. Please upgrade your plan or contact Infisical Sales for assistance."
          });
        }

        const gatewayV2 = await gatewayReadService.findGatewayById({ gatewayId, orgId: actor.org.id });
        if (!gatewayV2) {
          throw new NotFoundError({ message: getMissingGatewayMessage(gatewayId) });
        }

        await gatewayAttachService.assertIndividualGatewayAllowed({ orgId: actor.org.id, gatewayId });
      }
    }

    // Mutual exclusion: setting one clears the other.
    let gatewayIdValue: string | null | undefined;
    let gatewayPoolIdValue: string | null | undefined;
    if (gatewayId !== undefined && gatewayPoolId !== undefined) {
      gatewayIdValue = gatewayId;
      gatewayPoolIdValue = gatewayPoolId;
    } else if (gatewayId !== undefined) {
      gatewayIdValue = gatewayId;
      gatewayPoolIdValue = gatewayId !== null ? null : undefined;
    } else if (gatewayPoolId !== undefined) {
      gatewayPoolIdValue = gatewayPoolId;
      gatewayIdValue = gatewayPoolId !== null ? null : undefined;
    }

    const effectiveGatewayIdForUpdate = gatewayIdValue !== undefined ? gatewayIdValue : appConnection.gatewayId;
    const effectiveGatewayPoolIdForUpdate =
      gatewayPoolIdValue !== undefined ? gatewayPoolIdValue : appConnection.gatewayPoolId;

    if (effectiveGatewayPoolIdForUpdate) {
      const isNewPoolAttachment =
        gatewayPoolId !== undefined && gatewayPoolId !== appConnection.gatewayPoolId && gatewayPoolId !== null;
      if (isNewPoolAttachment) {
        await gatewayAttachService.resolveAttachableGatewayFromPool({
          poolId: effectiveGatewayPoolIdForUpdate,
          orgId: actor.org.id,
          actor
        });
      }
    }

    // prevent updating credentials or management status if platform managed
    if (appConnection.isPlatformManagedCredentials && (params.isPlatformManagedCredentials === false || credentials)) {
      throw new BadRequestError({
        message: "Cannot update credentials or management status for platform managed connections"
      });
    }

    let updatedCredentials: undefined | TAppConnection["credentials"];

    const { method } = appConnection as DiscriminativePick<TAppConnectionConfig, "app" | "method">;
    let validationGatewayIdForUpdate: string | null | undefined = effectiveGatewayIdForUpdate;

    const isGatewayChanging = isGatewayRouteDifferent(appConnection, {
      gatewayId: effectiveGatewayIdForUpdate,
      gatewayPoolId: effectiveGatewayPoolIdForUpdate
    });

    let credentialsInput = credentials;
    if (requiresGateway(app, method) && !effectiveGatewayIdForUpdate && !effectiveGatewayPoolIdForUpdate) {
      throw new BadRequestError({
        message: isGatewayAuthenticatedConnectionMethod(app, method)
          ? `${APP_CONNECTION_NAME_MAP[app]} Connection '${appConnection.name}' uses the ${getAppConnectionMethodName(method)} method, which authenticates as its gateway. Select another gateway or gateway pool instead of removing it.`
          : `${APP_CONNECTION_NAME_MAP[app]} Connection '${appConnection.name}' needs a gateway to reach the service it connects to. Select another gateway or gateway pool instead of removing it.`
      });
    }
    if (isGatewayAuthenticatedConnectionMethod(app, method)) {
      // The gateway is this connection's credential, so a different one has to pass validation like new credentials.
      if (!credentialsInput && isGatewayChanging) credentialsInput = {} as TUpdateAppConnectionDTO["credentials"];
    }
    if (
      requiresCredentialsOnGatewayChange(app, method) &&
      isGatewayChanging &&
      (effectiveGatewayIdForUpdate || effectiveGatewayPoolIdForUpdate) &&
      !credentials
    ) {
      throw new BadRequestError({
        message: `${APP_CONNECTION_NAME_MAP[app]} Connection '${appConnection.name}' hands its credentials to its gateway, so moving it to another gateway or gateway pool needs them again. Send the credentials in the same request.`
      });
    }

    if (credentialsInput) {
      // Only checked when the caller explicitly selects an app — merged-in existing credentials
      // (gitHubAppId undefined) keep already-configured connections editable.
      if (app === AppConnection.GitHub && method === GitHubConnectionMethod.App && appConnection.projectId) {
        const requestedGitHubAppId = (credentials as { gitHubAppId?: string | null }).gitHubAppId;
        if (requestedGitHubAppId) {
          await checkGitHubAppScopeAccess(requestedGitHubAppId, actor.org.id, orgPermission);
        }
      }

      let credentialsToValidate = credentialsInput;

      if (
        app === AppConnection.GitHub &&
        method === GitHubConnectionMethod.App &&
        (credentialsInput as { gitHubAppId?: string | null }).gitHubAppId === undefined
      ) {
        const existingCredentials = await decryptAppConnectionCredentials({
          orgId: appConnection.orgId,
          projectId: appConnection.projectId,
          encryptedCredentials: appConnection.encryptedCredentials,
          kmsDataKeyService
        });
        const existingGitHubAppId = (existingCredentials as { gitHubAppId?: string | null }).gitHubAppId;
        if (existingGitHubAppId) {
          credentialsToValidate = { ...credentialsInput, gitHubAppId: existingGitHubAppId } as typeof credentialsInput;
        }
      }

      if (
        !VALIDATE_APP_CONNECTION_CREDENTIALS_MAP[app].safeParse({
          method,
          credentials: credentialsToValidate
        }).success
      )
        throw new BadRequestError({
          message: `Invalid credential format for ${
            APP_CONNECTION_NAME_MAP[app]
          } Connection with method ${getAppConnectionMethodName(method, app)}`
        });

      const updateProject = appConnection.projectId ? await projectDAL.findProjectById(appConnection.projectId) : null;

      const runUpdateValidation = (validationGatewayId: string | null | undefined) =>
        validateAppConnectionCredentials(
          {
            app,
            orgId: actor.org.id,
            projectId: appConnection.projectId,
            connection: { id: appConnection.id, name: appConnection.name },
            version: appConnection.version,
            credentials: credentialsToValidate,
            method,
            gatewayId: validationGatewayId,
            projectType: updateProject?.type
          } as TAppConnectionConfig,
          gatewayConnectionService,
          gatewayReadService,
          {
            universalAuthService,
            gitHubAppDAL,
            kmsDataKeyService,
            instanceConfigService,
            keyStore,
            oidcIssuerService,
            actorId: actor.principal.id
          }
        );

      // Validation only dials the target and reads back, so retrying it on another member is safe.
      if (effectiveGatewayPoolIdForUpdate) {
        const outcome = await gatewayRoutingService.runWithPoolFailover(
          { poolId: effectiveGatewayPoolIdForUpdate, ...getAppConnectionGatewayPoolFilter(app, method) },
          runUpdateValidation
        );
        updatedCredentials = outcome.result;
        validationGatewayIdForUpdate = outcome.gatewayId;
      } else {
        updatedCredentials = await runUpdateValidation(effectiveGatewayIdForUpdate);
      }

      if (!updatedCredentials)
        throw new BadRequestError({ message: "Unable to validate connection - check credentials" });

      // A Stripe connection is bound to the account its API keys live in. Letting a reconnect point
      // it at a different account would strand every key a rotation already generated: Stripe answers
      // a delete for an unknown key with a 404, which rotation reads as already retired, so the keys
      // in the original account stay live with no way to revoke them through Infisical.
      if (app === AppConnection.Stripe) {
        const existingCredentials = await decryptAppConnectionCredentials({
          orgId: appConnection.orgId,
          projectId: appConnection.projectId,
          encryptedCredentials: appConnection.encryptedCredentials,
          kmsDataKeyService
        });

        const existingAccountId = (existingCredentials as { accountId?: string }).accountId;
        const updatedAccountId = (updatedCredentials as { accountId?: string }).accountId;

        if (existingAccountId && updatedAccountId !== existingAccountId) {
          throw new BadRequestError({
            message: `This connection is bound to Stripe account ${existingAccountId}, but the app was authorized on account ${updatedAccountId}. Reconnect using the same account, or create a new connection for ${updatedAccountId}.`
          });
        }
      }

      // Rules store this workspace's team keys and statuses, so a key from another workspace would quietly stop matching
      if (app === AppConnection.Linear) {
        const existingCredentials = await decryptAppConnectionCredentials({
          orgId: appConnection.orgId,
          projectId: appConnection.projectId,
          encryptedCredentials: appConnection.encryptedCredentials,
          kmsDataKeyService
        });

        const existing = existingCredentials as { workspaceId?: string; workspaceUrlKey?: string };
        const updated = updatedCredentials as { workspaceId?: string; workspaceUrlKey?: string };

        if (existing.workspaceId && updated.workspaceId !== existing.workspaceId) {
          throw new BadRequestError({
            message: `This connection is for the Linear workspace ${existing.workspaceUrlKey ?? existing.workspaceId}, but the new API key belongs to ${updated.workspaceUrlKey ?? "another workspace"}. Use a key from the same workspace, or create a new connection for the other one.`
          });
        }
      }
    }

    try {
      // Revokes the credential the new rotation replaced, so it only runs after commit.
      let revokeReplacedCredential: (() => Promise<void>) | undefined;

      const updateConnection = async (connectionCredentials: TAppConnection["credentials"] | undefined, tx: Knex) => {
        const txDataKeyService = kmsDataKeyService.within(sealKnexTransaction(tx));

        const encryptedCredentials = connectionCredentials
          ? await encryptAppConnectionCredentials({
              credentials: connectionCredentials,
              orgId: actor.org.id,
              kmsDataKeyService: txDataKeyService,
              projectId: appConnection.projectId
            })
          : undefined;

        const encryptedConfiguration =
          configuration !== undefined
            ? await encryptAppConnectionConfiguration({
                configuration,
                orgId: actor.org.id,
                kmsDataKeyService: txDataKeyService,
                projectId: appConnection.projectId
              })
            : undefined;

        return appConnectionDAL.updateById(
          connectionId,
          {
            orgId: actor.org.id,
            encryptedCredentials,
            ...(encryptedConfiguration !== undefined && { encryptedConfiguration }),
            ...(gatewayIdValue !== undefined && { gatewayId: gatewayIdValue }),
            ...(gatewayPoolIdValue !== undefined && { gatewayPoolId: gatewayPoolIdValue }),
            ...params
          },
          tx
        );
      };

      // Check if the connection has an existing rotation
      const existingRotation = await appConnectionCredentialRotationService.getRotationByConnectionId(connectionId);

      if (params.isPlatformManagedCredentials) {
        if (!updatedCredentials)
          // prevent enabling platform managed credentials without re-confirming credentials
          throw new BadRequestError({ message: "Credentials required to transition to platform managed credentials" });
      }

      const updatedConnection = await appConnectionDAL.transaction(async (tx) => {
        if (requiresCredentialsOnGatewayChange(app, method)) {
          await appConnectionDAL.lockByIdForUpdate(connectionId, tx);
          const currentConnection = await appConnectionDAL.findById(connectionId, tx);
          if (!currentConnection) {
            throw new NotFoundError({ message: `Could not find App Connection with ID ${connectionId}` });
          }
          if (isGatewayRouteDifferent(appConnection, currentConnection)) {
            throw new BadRequestError({
              message: `${APP_CONNECTION_NAME_MAP[app]} Connection '${appConnection.name}' moved to another gateway or gateway pool while this update was being saved. Send the update again.`
            });
          }
        }
        if (credentials && existingRotation) {
          // Credential change with active rotation: tear down old rotation first
          await appConnectionCredentialRotationService.updateRotation(
            { connectionId, isAutoRotationEnabled: false },
            tx
          );
        }

        let connection: TAppConnectionRaw;
        if (params.isPlatformManagedCredentials) {
          connection = await TRANSITION_CONNECTION_CREDENTIALS_TO_PLATFORM[app](
            {
              app,
              orgId: actor.org.id,
              credentials: updatedCredentials,
              method,
              gatewayId: validationGatewayIdForUpdate
            } as TAppConnectionConfig,
            (platformCredentials) => updateConnection(platformCredentials, tx),
            gatewayConnectionService
          );
        } else {
          connection = await updateConnection(updatedCredentials, tx);
        }

        // Keep the github_app_connections link in sync with the (re-validated) credentials: see
        // the matching block in createAppConnection.
        if (updatedCredentials && app === AppConnection.GitHub && method === GitHubConnectionMethod.App) {
          await gitHubAppDAL.upsertConnectionLink(
            {
              appConnectionId: connectionId,
              githubAppId: (updatedCredentials as { gitHubAppId?: string | null }).gitHubAppId ?? null
            },
            tx
          );
        }

        // Handle rotation updates
        if (isAutoRotationEnabled !== undefined || rotation) {
          if (isAutoRotationEnabled === false) {
            // Disabling rotation: preserve config but stop scheduling
            if (!credentials && existingRotation) {
              await appConnectionCredentialRotationService.updateRotation(
                { connectionId, isAutoRotationEnabled: false },
                tx
              );
            }
          } else if (credentials && existingRotation) {
            // Credentials were changed and rotation was torn down above: re-enable with updated config
            await appConnectionCredentialRotationService.updateRotation(
              {
                connectionId,
                isAutoRotationEnabled: true,
                rotationInterval: rotation?.rotationInterval ?? existingRotation.rotationInterval,
                rotateAtUtc:
                  rotation?.rotateAtUtc ?? (existingRotation.rotateAtUtc as { hours: number; minutes: number })
              },
              tx
            );
          } else if (existingRotation && isAutoRotationEnabled === true) {
            // Re-enabling rotation on a connection that was previously disabled
            await appConnectionCredentialRotationService.updateRotation(
              { connectionId, isAutoRotationEnabled: true, ...rotation },
              tx
            );
          } else if (!existingRotation && isAutoRotationEnabled && rotation) {
            // Enabling rotation on a connection that never had it
            if (!rotation.rotationInterval || !rotation.rotateAtUtc) {
              throw new BadRequestError({
                message: "Rotation interval and schedule are required when enabling rotation"
              });
            }
            const created = await appConnectionCredentialRotationService.createRotation(
              { connectionId, rotationInterval: rotation.rotationInterval, rotateAtUtc: rotation.rotateAtUtc },
              tx
            );
            revokeReplacedCredential = created.postCommitCallback;
            await appConnectionDAL.updateById(connectionId, { isAutoRotationEnabled: true }, tx);
          } else if (existingRotation && rotation) {
            // Updating schedule/interval on existing rotation
            await appConnectionCredentialRotationService.updateRotation({ connectionId, ...rotation }, tx);
          }
        } else if (credentials && existingRotation) {
          // Credentials changed but no rotation fields provided: re-enable with previous config
          await appConnectionCredentialRotationService.updateRotation(
            {
              connectionId,
              isAutoRotationEnabled: true,
              rotationInterval: existingRotation.rotationInterval,
              rotateAtUtc: existingRotation.rotateAtUtc as { hours: number; minutes: number }
            },
            tx
          );
        }

        return connection;
      });

      if (revokeReplacedCredential) await revokeReplacedCredential();

      return addAppConnectionFederatedCredential(await decryptAppConnection(updatedConnection, kmsDataKeyService));
    } catch (err) {
      if (err instanceof DatabaseError && (err.error as { code: string })?.code === DatabaseErrorCode.UniqueViolation) {
        throw new BadRequestError({ message: `An App Connection with the name "${params.name}" already exists` });
      }

      if (
        err instanceof DatabaseError &&
        (err.error as { code: string })?.code === DatabaseErrorCode.ForeignKeyViolation
      ) {
        // the github_app_connections link FK — the referenced GitHub App was deleted concurrently
        throw new BadRequestError({ message: "The selected GitHub App no longer exists. Please try again." });
      }

      throw err;
    }
  };

  const deleteAppConnection = async (
    app: AppConnection,
    connectionId: string,
    actor: TActorContext,
    scope?: TAppConnectionScope
  ) => {
    const appConnection = await appConnectionDAL.findById(connectionId);

    if (
      !appConnection ||
      appConnection.orgId !== actor.org.id ||
      (scope && appConnection.projectId !== scope.projectId)
    )
      throw new NotFoundError({ message: `Could not find App Connection with ID ${connectionId}` });

    if (appConnection.projectId) {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId: appConnection.projectId
      });

      permission.assert({
        action: ProjectPermissionAppConnectionActions.Delete,
        subject: ProjectPermissionSub.AppConnections,
        fields: { connectionId }
      });
    } else {
      const permission = await orgPermissionService.getOrgPermission({ actor, orgId: appConnection.orgId });

      permission.assert({
        action: OrgPermissionAppConnectionActions.Delete,
        subject: OrgPermissionSubjects.AppConnections,
        fields: { connectionId }
      });
    }

    if (appConnection.app !== app)
      throw new BadRequestError({ message: `App Connection with ID ${connectionId} is not for App "${app}"` });

    // TODO (scott): add option to delete all dependencies

    // Note: for GitHub App connections we intentionally do NOT uninstall the app installation on
    // GitHub or delete the underlying GitHub App — both are reusable across connections and are
    // managed separately (the app via the GitHub Apps settings page, the installation on GitHub).

    try {
      const deletedAppConnection = await appConnectionDAL.transaction(async (tx) => {
        await appConnectionDAL.lockByIdForUpdate(connectionId, tx);

        if (app === AppConnection.SentinelOne) {
          const templateNames = await appConnectionDAL.findDevicePostureUsage(connectionId, tx);
          if (templateNames.length) {
            throw new BadRequestError({
              message: `Cannot delete this App Connection because the PAM account template${templateNames.length === 1 ? "" : "s"} ${templateNames.join(", ")} check devices with it. Remove it from their Require Device Posture settings first.`
            });
          }
        }

        if (await externalCertificateAuthorityDAL.hasExternalCaLinkingDnsZoneConnection(appConnection.id, tx)) {
          throw new BadRequestError({
            message:
              "Cannot delete this App Connection because one or more external certificate authorities validate domains in DNS zones linked through it. Remove those DNS zones from the certificate authorities first."
          });
        }

        const pendingRequestIds = await certificateRequestDAL.findPendingIdsWithDcvRecordsOnConnection(
          appConnection.id,
          { limit: PENDING_DCV_REQUESTS_SHOWN + 1, tx }
        );
        if (pendingRequestIds.length) {
          const shownIds = pendingRequestIds.slice(0, PENDING_DCV_REQUESTS_SHOWN).join(", ");
          throw new BadRequestError({
            message: `Cannot delete this App Connection because ${pendingRequestIds.length === 1 ? "a pending certificate request still has" : "pending certificate requests still have"} DNS validation records created through it (${shownIds}${pendingRequestIds.length > PENDING_DCV_REQUESTS_SHOWN ? ", and more" : ""}). Wait for them to be issued or fail, or cancel them, then try again.`
          });
        }

        await tx.raw("SET CONSTRAINTS ALL IMMEDIATE");
        return appConnectionDAL.deleteById(connectionId, tx);
      });

      return addAppConnectionFederatedCredential(await decryptAppConnection(deletedAppConnection, kmsDataKeyService));
    } catch (err) {
      if (
        err instanceof DatabaseError &&
        (err.error as { code: string })?.code === DatabaseErrorCode.ForeignKeyViolation
      ) {
        const { constraint } = err.error as { constraint?: string };
        if (
          constraint === "approval_policy_auto_approval_inputs_connectionid_foreign" ||
          constraint === "approval_policy_auto_approval_conditions_connectionid_foreign" ||
          constraint === "auto_approval_condition_contexts_connectionid_foreign"
        ) {
          throw new BadRequestError({
            message:
              "Cannot delete this App Connection because one or more approval policies use it in their auto-approval rules. Remove it from those rules first."
          });
        }
        if (constraint === "organizations_aiconnectionid_foreign") {
          throw new BadRequestError({
            message:
              "Cannot delete this App Connection because the organization's AI features use it. Change the connection under Organization Settings > General > Model Selection first."
          });
        }
        if (constraint === "certificate_authority_secret_appconnectionid_foreign") {
          throw new BadRequestError({
            message:
              "Cannot delete this App Connection because a certificate authority signs with an AWS KMS key reached through it. Delete that certificate authority first."
          });
        }
        if (constraint === "pki_microsoft_autoenrollment_configs_appconnectionid_foreign") {
          throw new BadRequestError({
            message:
              "Cannot delete this App Connection because Microsoft Autoenrollment on an application's certificate profile looks up computers through it. Turn off Microsoft Autoenrollment there, or pick another LDAP connection, first."
          });
        }
        throw new BadRequestError({
          message:
            "Cannot delete App Connection with existing connections. Remove all existing connections and try again."
        });
      }

      throw err;
    }
  };

  const connectAppConnectionById = async <T extends TAppConnection>(
    app: AppConnection | AppConnection[],
    connectionId: string,
    actor: TActorContext
  ) => {
    const allowedApps = Array.isArray(app) ? app : [app];
    const appConnection = await appConnectionDAL.findById(connectionId);

    if (!appConnection || appConnection.orgId !== actor.org.id)
      throw new NotFoundError({ message: `Could not find App Connection with ID ${connectionId}` });

    const connectionApp = appConnection.app as AppConnection;

    if (appConnection.projectId) {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId: appConnection.projectId
      });

      permission.assert({
        action: ProjectPermissionAppConnectionActions.Connect,
        subject: ProjectPermissionSub.AppConnections,
        fields: { connectionId }
      });
    } else {
      const orgPermission = await orgPermissionService.getOrgPermission({ actor, orgId: appConnection.orgId });

      orgPermission.assert({
        action: OrgPermissionAppConnectionActions.Connect,
        subject: OrgPermissionSubjects.AppConnections,
        fields: { connectionId }
      });
    }

    if (!allowedApps.includes(connectionApp))
      throw new BadRequestError({
        message: `${
          APP_CONNECTION_NAME_MAP[connectionApp]
        } Connection with ID ${connectionId} cannot be used to connect to ${allowedApps
          .map((allowedApp) => APP_CONNECTION_NAME_MAP[allowedApp])
          .join(" or ")}`
      });

    await enterpriseAppCheck(
      licenseService,
      connectionApp,
      actor.org.id,
      "Failed to connect app due to plan restriction. Upgrade plan to access enterprise app connections."
    );

    const connectionProject = appConnection.projectId
      ? await projectDAL.findProjectById(appConnection.projectId)
      : null;

    const connection = await decryptAppConnection(appConnection, kmsDataKeyService);

    return { ...connection, projectType: connectionProject?.type } as unknown as T;
  };

  const validateAppConnectionUsageById = async (
    app: AppConnection | AppConnection[],
    { connectionId, projectId }: TValidateAppConnectionUsageByIdDTO,
    actor: TActorContext
  ) => {
    const appConnection = await connectAppConnectionById(app, connectionId, actor);

    if (appConnection.projectId && appConnection.projectId !== projectId) {
      throw new BadRequestError({
        message: `You cannot connect project App Connection with ID "${appConnection.id}" from project with ID "${appConnection.projectId}" to project with ID "${projectId}"`
      });
    }

    return appConnection;
  };

  const listAvailableAppConnectionsForUser = async (app: AppConnection, actor: TActorContext, projectId?: string) => {
    const orgPermission = await orgPermissionService.getOrgPermission({ actor });

    let availableProjectConnections: TAppConnections[] = [];

    if (projectId) {
      const project = await projectDAL.findProjectById(projectId);

      if (!project) throw new BadRequestError({ message: `Could not find project with ID ${projectId}` });

      const projectPermission = await projectPermissionService.getProjectPermission({ actor, projectId });

      projectPermission.assert({
        action: ProjectPermissionAppConnectionActions.Connect,
        subject: ProjectPermissionSub.AppConnections
      });

      const projectAppConnections = await appConnectionDAL.find({ app, projectId });

      availableProjectConnections = projectAppConnections.filter((connection) =>
        projectPermission.can({
          action: ProjectPermissionAppConnectionActions.Connect,
          subject: ProjectPermissionSub.AppConnections,
          fields: { connectionId: connection.id }
        })
      );
    }

    const orgAppConnections = await appConnectionDAL.find({ app, orgId: actor.org.id, projectId: null });

    const availableOrgConnections = orgAppConnections.filter((connection) =>
      orgPermission.can({
        action: OrgPermissionAppConnectionActions.Connect,
        subject: OrgPermissionSubjects.AppConnections,
        fields: { connectionId: connection.id }
      })
    );

    return [...availableOrgConnections, ...availableProjectConnections].sort((a, b) =>
      a.name.toLowerCase().localeCompare(b.name.toLowerCase())
    ) as Omit<TAppConnection, "credentials">[];
  };

  const findAppConnectionUsageById = async (app: AppConnection, connectionId: string, actor: TActorContext) => {
    const appConnection = await appConnectionDAL.findById(connectionId);

    if (!appConnection || appConnection.orgId !== actor.org.id)
      throw new NotFoundError({ message: `Could not find App Connection with ID ${connectionId}` });

    const permission = await orgPermissionService.getOrgPermission({ actor, orgId: appConnection.orgId });

    permission.assert({
      action: OrgPermissionAppConnectionActions.Read,
      subject: OrgPermissionSubjects.AppConnections
    });

    if (appConnection.app !== app)
      throw new BadRequestError({ message: `App Connection with ID ${connectionId} is not for App "${app}"` });

    const projectUsage = await appConnectionDAL.findAppConnectionUsageById(connectionId);

    return projectUsage;
  };

  const triggerCredentialRotation = async (
    { app, connectionId }: { app: AppConnection; connectionId: string },
    actor: TActorContext,
    scope?: TAppConnectionScope
  ) => {
    const appConnection = await appConnectionDAL.findById(connectionId);

    if (
      !appConnection ||
      appConnection.orgId !== actor.org.id ||
      (scope && appConnection.projectId !== scope.projectId)
    )
      throw new NotFoundError({ message: `Could not find App Connection with ID ${connectionId}` });

    if (appConnection.app !== app)
      throw new BadRequestError({ message: `App Connection with ID ${connectionId} is not for App "${app}"` });

    if (appConnection.projectId) {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId: appConnection.projectId
      });

      permission.assert({
        action: ProjectPermissionAppConnectionActions.RotateCredentials,
        subject: ProjectPermissionSub.AppConnections,
        fields: { connectionId }
      });
    } else {
      const permission = await orgPermissionService.getOrgPermission({ actor, orgId: appConnection.orgId });

      permission.assert({
        action: OrgPermissionAppConnectionActions.RotateCredentials,
        subject: OrgPermissionSubjects.AppConnections,
        fields: { connectionId }
      });
    }

    return appConnectionCredentialRotationService.triggerRotation({ connectionId });
  };

  return {
    listAppConnectionOptions: (projectType?: ProjectType) =>
      listAppConnectionOptions(instanceConfigService, projectType),
    listAppConnections,
    findAppConnectionById,
    findAppConnectionByName,
    createAppConnection,
    updateAppConnection,
    deleteAppConnection,
    connectAppConnectionById,
    validateAppConnectionUsageById,
    listAvailableAppConnectionsForUser,
    findAppConnectionUsageById,
    triggerCredentialRotation,
    github: githubConnectionService(connectAppConnectionById, gatewayConnectionService, gatewayRoutingService, {
      gitHubAppDAL,
      kmsDataKeyService,
      instanceConfigService
    }),
    githubRadar: githubRadarConnectionService(connectAppConnectionById, instanceConfigService),
    githubIac: githubIacConnectionService(connectAppConnectionById, instanceConfigService),
    gcp: gcpConnectionService(connectAppConnectionById, {
      appConnectionDAL,
      kmsDataKeyService,
      oidcIssuerService,
      instanceConfigService
    }),
    databricks: databricksConnectionService(
      connectAppConnectionById,
      appConnectionDAL,
      kmsDataKeyService,
      gatewayConnectionService,
      gatewayRoutingService
    ),
    aws: awsConnectionService(connectAppConnectionById, instanceConfigService),
    kempLoadMaster: kempLoadMasterConnectionService(
      connectAppConnectionById,
      gatewayConnectionService,
      gatewayRoutingService
    ),
    imperva: impervaConnectionService(connectAppConnectionById, gatewayConnectionService, gatewayRoutingService),
    humanitec: humanitecConnectionService(connectAppConnectionById),
    terraformCloud: terraformCloudConnectionService(connectAppConnectionById),
    camunda: camundaConnectionService(connectAppConnectionById, appConnectionDAL, kmsDataKeyService),
    vercel: vercelConnectionService(connectAppConnectionById),
    qovery: qoveryConnectionService(connectAppConnectionById),
    ona: onaConnectionService(connectAppConnectionById),
    azureClientSecrets: azureClientSecretsConnectionService(
      connectAppConnectionById,
      appConnectionDAL,
      kmsDataKeyService,
      instanceConfigService,
      oidcIssuerService
    ),
    azureDevOps: azureDevOpsConnectionService(
      connectAppConnectionById,
      appConnectionDAL,
      kmsDataKeyService,
      instanceConfigService,
      oidcIssuerService
    ),
    auth0: auth0ConnectionService(connectAppConnectionById, appConnectionDAL, kmsDataKeyService),
    salesforce: salesforceConnectionService(connectAppConnectionById),
    hcvault: hcVaultConnectionService(connectAppConnectionById, gatewayConnectionService, gatewayRoutingService),
    windmill: windmillConnectionService(connectAppConnectionById),
    teamcity: teamcityConnectionService(connectAppConnectionById),
    oci: ociConnectionService(connectAppConnectionById, licenseService),
    onepass: onePassConnectionService(connectAppConnectionById),
    keeper: keeperConnectionService(connectAppConnectionById),
    cloud66: cloud66ConnectionService(connectAppConnectionById),
    heroku: herokuConnectionService(
      connectAppConnectionById,
      appConnectionDAL,
      kmsDataKeyService,
      instanceConfigService
    ),
    render: renderConnectionService(connectAppConnectionById),
    flyio: flyioConnectionService(connectAppConnectionById),
    triggerDev: triggerDevConnectionService(connectAppConnectionById),
    gitlab: gitlabConnectionService(
      connectAppConnectionById,
      appConnectionDAL,
      kmsDataKeyService,
      instanceConfigService
    ),
    cloudflare: cloudflareConnectionService(connectAppConnectionById),
    convex: convexConnectionService(connectAppConnectionById),
    venafi: venafiConnectionService(connectAppConnectionById),
    azureAdcs: azureAdcsConnectionService(connectAppConnectionById),
    adcs: adcsConnectionService(
      connectAppConnectionById,
      gatewayConnectionService,
      gatewayReadService,
      gatewayRoutingService
    ),
    ldap: ldapConnectionService(connectAppConnectionById, gatewayConnectionService, gatewayRoutingService, keyStore),
    dnsMadeEasy: dnsMadeEasyConnectionService(connectAppConnectionById),
    ultraDNS: ultraDNSConnectionService(connectAppConnectionById),
    azureDns: azureDnsConnectionService(connectAppConnectionById, oidcIssuerService),
    zabbix: zabbixConnectionService(connectAppConnectionById),
    railway: railwayConnectionService(connectAppConnectionById),
    hasuraCloud: hasuraCloudConnectionService(connectAppConnectionById),
    bitbucket: bitbucketConnectionService(connectAppConnectionById),
    checkly: checklyConnectionService(connectAppConnectionById),
    supabase: supabaseConnectionService(connectAppConnectionById),
    rundeck: rundeckConnectionService(connectAppConnectionById),
    portainer: portainerConnectionService(connectAppConnectionById, gatewayConnectionService, gatewayRoutingService),
    jenkins: jenkinsConnectionService(connectAppConnectionById, gatewayConnectionService, gatewayRoutingService),
    coolify: coolifyConnectionService(connectAppConnectionById, gatewayConnectionService, gatewayRoutingService),
    buildkite: buildkiteConnectionService(connectAppConnectionById),
    digitalOcean: digitalOceanAppPlatformConnectionService(connectAppConnectionById),
    netlify: netlifyConnectionService(connectAppConnectionById),
    northflank: northflankConnectionService(connectAppConnectionById),
    externalInfisical: externalInfisicalConnectionService(connectAppConnectionById),
    okta: oktaConnectionService(connectAppConnectionById),
    datadog: datadogConnectionService(connectAppConnectionById),
    anthropic: anthropicConnectionService(connectAppConnectionById),
    openai: openaiConnectionService(connectAppConnectionById),
    openRouter: openRouterConnectionService(connectAppConnectionById),
    laravelForge: laravelForgeConnectionService(connectAppConnectionById),
    chef: chefConnectionService(
      connectAppConnectionById,
      licenseService,
      gatewayConnectionService,
      gatewayRoutingService
    ),
    octopusDeploy: octopusDeployConnectionService(connectAppConnectionById),
    dbt: dbtConnectionService(connectAppConnectionById),
    circleci: circleciConnectionService(connectAppConnectionById),
    azureEntraId: azureEntraIdConnectionService(
      connectAppConnectionById,
      appConnectionDAL,
      kmsDataKeyService,
      oidcIssuerService
    ),
    doppler: dopplerConnectionService(connectAppConnectionById),
    digicert: digicertConnectionService(connectAppConnectionById),
    travisCI: travisCIConnectionService(connectAppConnectionById),
    snowflake: snowflakeConnectionService(connectAppConnectionById),
    litellm: liteLLMConnectionService(connectAppConnectionById),
    fireworks: fireworksConnectionService(connectAppConnectionById),
    nutanixPrismCentral: nutanixPrismCentralConnectionService(
      connectAppConnectionById,
      gatewayConnectionService,
      gatewayRoutingService
    ),
    powerDns: powerDnsConnectionService(connectAppConnectionById, gatewayConnectionService, gatewayRoutingService),
    paloAltoNetworks: paloAltoNetworksConnectionService(
      connectAppConnectionById,
      gatewayConnectionService,
      gatewayRoutingService
    ),
    spacelift: spaceliftConnectionService(connectAppConnectionById)
  };
};
