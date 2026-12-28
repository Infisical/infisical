import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";

import { ChefLookups } from "../../ee/clients/chef/lookups";
import { OciLookups } from "../../ee/clients/oci/lookups";
import {
  TAppConnectionsLegacyPorts,
  TConnectAppConnection,
  TGitHubAppCredentialsSource,
  TRefreshedCredentialsWriter,
  TGatewayServices
} from "../services/dependencies";
import { OnePassLookups } from "./1password/lookups";
import { AdcsLookups } from "./adcs/lookups";
import { AnthropicLookups } from "./anthropic/lookups";
import { Auth0Lookups } from "./auth0/lookups";
import { AwsLookups } from "./aws/lookups";
import { AzureAdcsLookups } from "./azure-adcs/lookups";
import { AzureClientSecretsLookups } from "./azure-client-secrets/lookups";
import { AzureDevOpsLookups } from "./azure-devops/lookups";
import { AzureDnsLookups } from "./azure-dns/lookups";
import { AzureEntraIdLookups } from "./azure-entra-id/lookups";
import { BitbucketLookups } from "./bitbucket/lookups";
import { BuildkiteLookups } from "./buildkite/lookups";
import { CamundaLookups } from "./camunda/lookups";
import { ChecklyLookups } from "./checkly/lookups";
import { CircleCILookups } from "./circleci/lookups";
import { Cloud66Lookups } from "./cloud-66/lookups";
import { CloudflareLookups } from "./cloudflare/lookups";
import { ConvexLookups } from "./convex/lookups";
import { CoolifyLookups } from "./coolify/lookups";
import { DatabricksLookups } from "./databricks/lookups";
import { DatadogLookups } from "./datadog/lookups";
import { DbtLookups } from "./dbt/lookups";
import { DenoDeployLookups } from "./deno-deploy/lookups";
import { DigiCertLookups } from "./digicert/lookups";
import { DigitalOceanLookups } from "./digital-ocean/lookups";
import { DnsMadeEasyLookups } from "./dns-made-easy/lookups";
import { ExternalInfisicalLookups } from "./external-infisical/lookups";
import { FireworksLookups } from "./fireworks/lookups";
import { FlyioLookups } from "./flyio/lookups";
import { GcpLookups } from "./gcp/lookups";
import { GitHubIacLookups } from "./github-iac/lookups";
import { GitHubRadarLookups } from "./github-radar/lookups";
import { GitHubLookups } from "./github/lookups";
import { GitLabLookups } from "./gitlab/lookups";
import { HasuraCloudLookups } from "./hasura-cloud/lookups";
import { HcVaultLookups } from "./hc-vault/lookups";
import { HerokuLookups } from "./heroku/lookups";
import { HumanitecLookups } from "./humanitec/lookups";
import { ImpervaLookups } from "./imperva/lookups";
import { JenkinsLookups } from "./jenkins/lookups";
import { KeeperLookups } from "./keeper/lookups";
import { KempLoadMasterLookups } from "./kemp-loadmaster/lookups";
import { LaravelForgeLookups } from "./laravel-forge/lookups";
import { LdapLookups } from "./ldap/lookups";
import { LiteLLMLookups } from "./litellm/lookups";
import { NetlifyLookups } from "./netlify/lookups";
import { NorthflankLookups } from "./northflank/lookups";
import { NutanixPrismCentralLookups } from "./nutanix-prism-central/lookups";
import { OctopusDeployLookups } from "./octopus-deploy/lookups";
import { OktaLookups } from "./okta/lookups";
import { OnaLookups } from "./ona/lookups";
import { OpenRouterLookups } from "./open-router/lookups";
import { OpenAILookups } from "./openai/lookups";
import { PaloAltoNetworksLookups } from "./palo-alto-networks/lookups";
import { PortainerLookups } from "./portainer/lookups";
import { PowerDnsLookups } from "./powerdns/lookups";
import { QoveryLookups } from "./qovery/lookups";
import { RailwayLookups } from "./railway/lookups";
import { RenderLookups } from "./render/lookups";
import { RundeckLookups } from "./rundeck/lookups";
import { SalesforceLookups } from "./salesforce/lookups";
import { SnowflakeLookups } from "./snowflake/lookups";
import { SpaceliftLookups } from "./spacelift/lookups";
import { SupabaseLookups } from "./supabase/lookups";
import { TeamCityLookups } from "./teamcity/lookups";
import { TerraformCloudLookups } from "./terraform-cloud/lookups";
import { TravisCILookups } from "./travis-ci/lookups";
import { TriggerDevLookups } from "./trigger-dev/lookups";
import { UltraDnsLookups } from "./ultradns/lookups";
import { VenafiLookups } from "./venafi/lookups";
import { VercelLookups } from "./vercel/lookups";
import { WindmillLookups } from "./windmill/lookups";
import { ZabbixLookups } from "./zabbix/lookups";

type TProviderLookupsDeps = {
  connect: TConnectAppConnection;
  connectionAccessService: TRefreshedCredentialsWriter;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  licenseService: TLicenseService;
  keyStore: TDomainKeyStore;
  gateway: Pick<TGatewayServices, "gatewayConnectionService" | "gatewayReadService" | "gatewayRoutingService">;
  legacyPorts: Pick<TAppConnectionsLegacyPorts, "oidcIssuerService">;
  gitHubAppCredentials: TGitHubAppCredentialsSource;
};

export type TProviderLookups = ReturnType<typeof buildProviderLookups>;

/** Per-provider lookups behind `/app-connections/<provider>/:connectionId/...`. */
export const buildProviderLookups = ({
  connect,
  connectionAccessService,
  kmsDataKeyService,
  instanceConfigService,
  licenseService,
  keyStore,
  gateway,
  legacyPorts,
  gitHubAppCredentials
}: TProviderLookupsDeps) => {
  const { oidcIssuerService } = legacyPorts;
  const { gatewayConnectionService, gatewayReadService, gatewayRoutingService } = gateway;

  return {
    github: new GitHubLookups(connect, {
      gatewayConnectionService,
      gatewayRoutingService,
      gitHubAppCredentials,
      instanceConfigService
    }),
    githubRadar: new GitHubRadarLookups(connect, instanceConfigService),
    githubIac: new GitHubIacLookups(connect, instanceConfigService),
    gcp: new GcpLookups(connect, {
      connectionAccessService,
      oidcIssuerService,
      instanceConfigService
    }),
    databricks: new DatabricksLookups(
      connect,
      connectionAccessService,
      gatewayConnectionService,
      gatewayRoutingService
    ),
    aws: new AwsLookups(connect, instanceConfigService),
    kempLoadMaster: new KempLoadMasterLookups(connect, gatewayConnectionService, gatewayRoutingService),
    imperva: new ImpervaLookups(connect, gatewayConnectionService, gatewayRoutingService),
    humanitec: new HumanitecLookups(connect),
    terraformCloud: new TerraformCloudLookups(connect),
    camunda: new CamundaLookups(connect, connectionAccessService, kmsDataKeyService),
    vercel: new VercelLookups(connect),
    qovery: new QoveryLookups(connect),
    ona: new OnaLookups(connect),
    azureClientSecrets: new AzureClientSecretsLookups(
      connect,
      connectionAccessService,
      instanceConfigService,
      oidcIssuerService
    ),
    azureDevOps: new AzureDevOpsLookups(connect, connectionAccessService, instanceConfigService, oidcIssuerService),
    auth0: new Auth0Lookups(connect, connectionAccessService, kmsDataKeyService),
    salesforce: new SalesforceLookups(connect),
    hcvault: new HcVaultLookups(connect, gatewayConnectionService, gatewayRoutingService),
    windmill: new WindmillLookups(connect),
    teamcity: new TeamCityLookups(connect),
    oci: new OciLookups(connect, licenseService),
    onepass: new OnePassLookups(connect),
    keeper: new KeeperLookups(connect),
    cloud66: new Cloud66Lookups(connect),
    heroku: new HerokuLookups(connect, { connectionAccessService, instanceConfigService }),
    render: new RenderLookups(connect),
    flyio: new FlyioLookups(connect),
    triggerDev: new TriggerDevLookups(connect),
    gitlab: new GitLabLookups(connect, { connectionAccessService, instanceConfigService }),
    cloudflare: new CloudflareLookups(connect),
    convex: new ConvexLookups(connect),
    venafi: new VenafiLookups(connect),
    azureAdcs: new AzureAdcsLookups(connect),
    adcs: new AdcsLookups(connect, gatewayConnectionService, gatewayReadService, gatewayRoutingService),
    ldap: new LdapLookups(connect, gatewayConnectionService, gatewayRoutingService, keyStore),
    dnsMadeEasy: new DnsMadeEasyLookups(connect),
    ultraDNS: new UltraDnsLookups(connect),
    azureDns: new AzureDnsLookups(connect, oidcIssuerService),
    zabbix: new ZabbixLookups(connect),
    railway: new RailwayLookups(connect),
    hasuraCloud: new HasuraCloudLookups(connect),
    bitbucket: new BitbucketLookups(connect),
    checkly: new ChecklyLookups(connect),
    supabase: new SupabaseLookups(connect),
    rundeck: new RundeckLookups(connect),
    portainer: new PortainerLookups(connect, gatewayConnectionService, gatewayRoutingService),
    jenkins: new JenkinsLookups(connect, gatewayConnectionService, gatewayRoutingService),
    coolify: new CoolifyLookups(connect, gatewayConnectionService, gatewayRoutingService),
    buildkite: new BuildkiteLookups(connect),
    digitalOcean: new DigitalOceanLookups(connect),
    netlify: new NetlifyLookups(connect),
    northflank: new NorthflankLookups(connect),
    externalInfisical: new ExternalInfisicalLookups(connect),
    okta: new OktaLookups(connect),
    datadog: new DatadogLookups(connect),
    anthropic: new AnthropicLookups(connect),
    openai: new OpenAILookups(connect),
    openRouter: new OpenRouterLookups(connect),
    laravelForge: new LaravelForgeLookups(connect),
    chef: new ChefLookups(connect, licenseService, gatewayConnectionService, gatewayRoutingService),
    octopusDeploy: new OctopusDeployLookups(connect),
    dbt: new DbtLookups(connect),
    denoDeploy: new DenoDeployLookups(connect),
    circleci: new CircleCILookups(connect),
    azureEntraId: new AzureEntraIdLookups(connect, connectionAccessService, oidcIssuerService),
    digicert: new DigiCertLookups(connect),
    travisCI: new TravisCILookups(connect),
    snowflake: new SnowflakeLookups(connect),
    litellm: new LiteLLMLookups(connect),
    fireworks: new FireworksLookups(connect),
    nutanixPrismCentral: new NutanixPrismCentralLookups(connect, gatewayConnectionService, gatewayRoutingService),
    powerDns: new PowerDnsLookups(connect, gatewayConnectionService, gatewayRoutingService),
    paloAltoNetworks: new PaloAltoNetworksLookups(connect, gatewayConnectionService, gatewayRoutingService),
    spacelift: new SpaceliftLookups(connect)
  };
};
