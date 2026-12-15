import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";

import { ChefConnectionService } from "../../ee/clients/chef/chef-connection-service";
import { OciConnectionService } from "../../ee/clients/oci/oci-connection-service";
import {
  TAppConnectionsLegacyPorts,
  TConnectAppConnection,
  TRefreshedCredentialsWriter,
  TGatewayServices
} from "../services/dependencies";
import { OnePassConnectionService } from "./1password/1password-connection-service";
import { AdcsConnectionService } from "./adcs/adcs-connection-service";
import { AnthropicConnectionService } from "./anthropic/anthropic-connection-service";
import { Auth0ConnectionService } from "./auth0/auth0-connection-service";
import { AwsConnectionService } from "./aws/aws-connection-service";
import { AzureAdcsConnectionService } from "./azure-adcs/azure-adcs-connection-service";
import { azureClientSecretsConnectionService } from "./azure-client-secrets/azure-client-secrets-service";
import { azureDevOpsConnectionService } from "./azure-devops/azure-devops-service";
import { AzureDnsConnectionService } from "./azure-dns/azure-dns-connection-service";
import { AzureEntraIdConnectionService } from "./azure-entra-id/azure-entra-id-connection-service";
import { BitbucketConnectionService } from "./bitbucket/bitbucket-connection-service";
import { BuildkiteConnectionService } from "./buildkite/buildkite-connection-service";
import { CamundaConnectionService } from "./camunda/camunda-connection-service";
import { ChecklyConnectionService } from "./checkly/checkly-connection-service";
import { CircleciConnectionService } from "./circleci/circleci-connection-service";
import { Cloud66ConnectionService } from "./cloud-66/cloud-66-connection-service";
import { CloudflareConnectionService } from "./cloudflare/cloudflare-connection-service";
import { ConvexConnectionService } from "./convex/convex-connection-service";
import { CoolifyConnectionService } from "./coolify/coolify-connection-service";
import { DatabricksConnectionService } from "./databricks/databricks-connection-service";
import { DatadogConnectionService } from "./datadog/datadog-connection-service";
import { DbtConnectionService } from "./dbt/dbt-connection-service";
import { DigicertConnectionService } from "./digicert/digicert-connection-service";
import { DigitalOceanAppPlatformConnectionService } from "./digital-ocean/digital-ocean-connection-service";
import { DnsMadeEasyConnectionService } from "./dns-made-easy/dns-made-easy-connection-service";
import { DopplerConnectionService } from "./doppler/doppler-connection-service";
import { ExternalInfisicalConnectionService } from "./external-infisical/external-infisical-connection-service";
import { FireworksConnectionService } from "./fireworks/fireworks-connection-service";
import { FlyioConnectionService } from "./flyio/flyio-connection-service";
import { GcpConnectionService } from "./gcp/gcp-connection-service";
import { GithubRadarConnectionService } from "./github-radar/github-radar-connection-service";
import { GithubConnectionService } from "./github/github-connection-service";
import { GitlabConnectionService } from "./gitlab/gitlab-connection-service";
import { HasuraCloudConnectionService } from "./hasura-cloud/hasura-cloud-connection-service";
import { HcVaultConnectionService } from "./hc-vault/hc-vault-connection-service";
import { HerokuConnectionService } from "./heroku/heroku-connection-service";
import { HumanitecConnectionService } from "./humanitec/humanitec-connection-service";
import { ImpervaConnectionService } from "./imperva/imperva-connection-service";
import { JenkinsConnectionService } from "./jenkins/jenkins-connection-service";
import { KeeperConnectionService } from "./keeper/keeper-connection-service";
import { KempLoadMasterConnectionService } from "./kemp-loadmaster/kemp-loadmaster-connection-service";
import { LaravelForgeConnectionService } from "./laravel-forge/laravel-forge-connection-service";
import { LdapConnectionService } from "./ldap/ldap-connection-service";
import { LiteLLMConnectionService } from "./litellm/litellm-connection-service";
import { NetlifyConnectionService } from "./netlify/netlify-connection-service";
import { NorthflankConnectionService } from "./northflank/northflank-connection-service";
import { NutanixPrismCentralConnectionService } from "./nutanix-prism-central/nutanix-prism-central-connection-service";
import { OctopusDeployConnectionService } from "./octopus-deploy/octopus-deploy-connection-service";
import { OktaConnectionService } from "./okta/okta-connection-service";
import { OnaConnectionService } from "./ona/ona-connection-service";
import { OpenRouterConnectionService } from "./open-router/open-router-connection-service";
import { OpenaiConnectionService } from "./openai/openai-connection-service";
import { PaloAltoNetworksConnectionService } from "./palo-alto-networks/palo-alto-networks-connection-service";
import { PortainerConnectionService } from "./portainer/portainer-connection-service";
import { PowerDnsConnectionService } from "./powerdns/powerdns-connection-service";
import { QoveryConnectionService } from "./qovery/qovery-connection-service";
import { RailwayConnectionService } from "./railway/railway-connection-service";
import { RenderConnectionService } from "./render/render-connection-service";
import { RundeckConnectionService } from "./rundeck/rundeck-connection-service";
import { SalesforceConnectionService } from "./salesforce/salesforce-connection-service";
import { SnowflakeConnectionService } from "./snowflake/snowflake-connection-service";
import { SpaceliftConnectionService } from "./spacelift/spacelift-connection-service";
import { SupabaseConnectionService } from "./supabase/supabase-connection-service";
import { TeamcityConnectionService } from "./teamcity/teamcity-connection-service";
import { TerraformCloudConnectionService } from "./terraform-cloud/terraform-cloud-connection-service";
import { TravisCIConnectionService } from "./travis-ci/travis-ci-connection-service";
import { TriggerDevConnectionService } from "./trigger-dev/trigger-dev-connection-service";
import { UltraDNSConnectionService } from "./ultradns/ultradns-connection-service";
import { VenafiConnectionService } from "./venafi/venafi-connection-service";
import { VercelConnectionService } from "./vercel/vercel-connection-service";
import { WindmillConnectionService } from "./windmill/windmill-connection-service";
import { ZabbixConnectionService } from "./zabbix/zabbix-connection-service";

type TProviderConnectionServicesDeps = {
  connect: TConnectAppConnection;
  connectionAccessService: TRefreshedCredentialsWriter;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  licenseService: TLicenseService;
  keyStore: TDomainKeyStore;
  gateway: Pick<TGatewayServices, "gatewayConnectionService" | "gatewayReadService" | "gatewayRoutingService">;
  legacyPorts: Pick<TAppConnectionsLegacyPorts, "gitHubAppDAL" | "oidcIssuerService">;
};

export type TProviderConnectionServices = ReturnType<typeof buildProviderConnectionServices>;

/** Per-provider lookups behind `/app-connections/<provider>/:connectionId/...`. */
export const buildProviderConnectionServices = ({
  connect,
  connectionAccessService,
  kmsDataKeyService,
  instanceConfigService,
  licenseService,
  keyStore,
  gateway,
  legacyPorts
}: TProviderConnectionServicesDeps) => {
  const { gitHubAppDAL, oidcIssuerService } = legacyPorts;
  const { gatewayConnectionService, gatewayReadService, gatewayRoutingService } = gateway;

  return {
    github: new GithubConnectionService(connect, gatewayConnectionService, gatewayRoutingService, {
      gitHubAppDAL,
      kmsDataKeyService,
      instanceConfigService
    }),
    githubRadar: new GithubRadarConnectionService(connect, instanceConfigService),
    gcp: new GcpConnectionService(connect, {
      connectionAccessService,
      kmsDataKeyService,
      oidcIssuerService,
      instanceConfigService
    }),
    databricks: new DatabricksConnectionService(
      connect,
      connectionAccessService,
      kmsDataKeyService,
      gatewayConnectionService,
      gatewayRoutingService
    ),
    aws: new AwsConnectionService(connect, instanceConfigService),
    kempLoadMaster: new KempLoadMasterConnectionService(connect, gatewayConnectionService, gatewayRoutingService),
    imperva: new ImpervaConnectionService(connect, gatewayConnectionService, gatewayRoutingService),
    humanitec: new HumanitecConnectionService(connect),
    terraformCloud: new TerraformCloudConnectionService(connect),
    camunda: new CamundaConnectionService(connect, connectionAccessService, kmsDataKeyService),
    vercel: new VercelConnectionService(connect),
    qovery: new QoveryConnectionService(connect),
    ona: new OnaConnectionService(connect),
    azureClientSecrets: azureClientSecretsConnectionService(
      connect,
      connectionAccessService,
      kmsDataKeyService,
      instanceConfigService,
      oidcIssuerService
    ),
    azureDevOps: azureDevOpsConnectionService(
      connect,
      connectionAccessService,
      kmsDataKeyService,
      instanceConfigService,
      oidcIssuerService
    ),
    auth0: new Auth0ConnectionService(connect, connectionAccessService, kmsDataKeyService),
    salesforce: new SalesforceConnectionService(connect),
    hcvault: new HcVaultConnectionService(connect, gatewayConnectionService, gatewayRoutingService),
    windmill: new WindmillConnectionService(connect),
    teamcity: new TeamcityConnectionService(connect),
    oci: new OciConnectionService(connect, licenseService),
    onepass: new OnePassConnectionService(connect),
    keeper: new KeeperConnectionService(connect),
    cloud66: new Cloud66ConnectionService(connect),
    heroku: new HerokuConnectionService(connect, connectionAccessService, kmsDataKeyService, instanceConfigService),
    render: new RenderConnectionService(connect),
    flyio: new FlyioConnectionService(connect),
    triggerDev: new TriggerDevConnectionService(connect),
    gitlab: new GitlabConnectionService(connect, connectionAccessService, kmsDataKeyService, instanceConfigService),
    cloudflare: new CloudflareConnectionService(connect),
    convex: new ConvexConnectionService(connect),
    venafi: new VenafiConnectionService(connect),
    azureAdcs: new AzureAdcsConnectionService(connect),
    adcs: new AdcsConnectionService(connect, gatewayConnectionService, gatewayReadService, gatewayRoutingService),
    ldap: new LdapConnectionService(connect, gatewayConnectionService, gatewayRoutingService, keyStore),
    dnsMadeEasy: new DnsMadeEasyConnectionService(connect),
    ultraDNS: new UltraDNSConnectionService(connect),
    azureDns: new AzureDnsConnectionService(connect, oidcIssuerService),
    zabbix: new ZabbixConnectionService(connect),
    railway: new RailwayConnectionService(connect),
    hasuraCloud: new HasuraCloudConnectionService(connect),
    bitbucket: new BitbucketConnectionService(connect),
    checkly: new ChecklyConnectionService(connect),
    supabase: new SupabaseConnectionService(connect),
    rundeck: new RundeckConnectionService(connect),
    portainer: new PortainerConnectionService(connect, gatewayConnectionService, gatewayRoutingService),
    jenkins: new JenkinsConnectionService(connect, gatewayConnectionService, gatewayRoutingService),
    coolify: new CoolifyConnectionService(connect, gatewayConnectionService, gatewayRoutingService),
    buildkite: new BuildkiteConnectionService(connect),
    digitalOcean: new DigitalOceanAppPlatformConnectionService(connect),
    netlify: new NetlifyConnectionService(connect),
    northflank: new NorthflankConnectionService(connect),
    externalInfisical: new ExternalInfisicalConnectionService(connect),
    okta: new OktaConnectionService(connect),
    datadog: new DatadogConnectionService(connect),
    anthropic: new AnthropicConnectionService(connect),
    openai: new OpenaiConnectionService(connect),
    openRouter: new OpenRouterConnectionService(connect),
    laravelForge: new LaravelForgeConnectionService(connect),
    chef: new ChefConnectionService(connect, licenseService, gatewayConnectionService, gatewayRoutingService),
    octopusDeploy: new OctopusDeployConnectionService(connect),
    dbt: new DbtConnectionService(connect),
    circleci: new CircleciConnectionService(connect),
    azureEntraId: new AzureEntraIdConnectionService(
      connect,
      connectionAccessService,
      kmsDataKeyService,
      oidcIssuerService
    ),
    doppler: new DopplerConnectionService(connect),
    digicert: new DigicertConnectionService(connect),
    travisCI: new TravisCIConnectionService(connect),
    snowflake: new SnowflakeConnectionService(connect),
    litellm: new LiteLLMConnectionService(connect),
    fireworks: new FireworksConnectionService(connect),
    nutanixPrismCentral: new NutanixPrismCentralConnectionService(
      connect,
      gatewayConnectionService,
      gatewayRoutingService
    ),
    powerDns: new PowerDnsConnectionService(connect, gatewayConnectionService, gatewayRoutingService),
    paloAltoNetworks: new PaloAltoNetworksConnectionService(connect, gatewayConnectionService, gatewayRoutingService),
    spacelift: new SpaceliftConnectionService(connect)
  };
};
