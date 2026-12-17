import { useMemo, useState } from "react";
import { InfoIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { Button } from "@app/components/v3";
import { APP_CONNECTION_MAP, isFederatedAppConnection } from "@app/helpers/appConnections";
import { useScopeVariant } from "@app/hooks";
import {
  TAppConnection,
  useCreateAppConnection,
  useUpdateAppConnection
} from "@app/hooks/api/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { ProjectType } from "@app/hooks/api/projects/types";
import { DiscriminativePick } from "@app/types";

import { OnePassConnectionForm } from "./1PasswordConnectionForm";
import { AdcsConnectionForm } from "./AdcsConnectionForm";
import { AnthropicConnectionForm } from "./AnthropicConnectionForm";
import { AppConnectionFormProvider, useAppConnectionForm } from "./AppConnectionFormContext";
import { Auth0ConnectionForm } from "./Auth0ConnectionForm";
import { AwsConnectionForm } from "./AwsConnectionForm";
import { AzureADCSConnectionForm } from "./AzureADCSConnectionForm";
import { AzureAppConfigurationConnectionForm } from "./AzureAppConfigurationConnectionForm";
import { AzureBlobStorageConnectionForm } from "./AzureBlobStorageConnectionForm";
import { AzureClientSecretsConnectionForm } from "./AzureClientSecretsConnectionForm";
import { AzureDevOpsConnectionForm } from "./AzureDevOpsConnectionForm";
import { AzureDNSConnectionForm } from "./AzureDNSConnectionForm";
import { AzureEntraIdConnectionForm } from "./AzureEntraIdConnectionForm";
import { AzureKeyVaultConnectionForm } from "./AzureKeyVaultConnectionForm";
import { BitbucketConnectionForm } from "./BitbucketConnectionForm";
import { BuildkiteConnectionForm } from "./BuildkiteConnectionForm";
import { CamundaConnectionForm } from "./CamundaConnectionForm";
import { ChecklyConnectionForm } from "./ChecklyConnectionForm";
import { ChefConnectionForm } from "./ChefConnectionForm";
import { CircleCIConnectionForm } from "./CircleCIConnectionForm";
import { ClickHouseConnectionForm } from "./ClickHouseConnectionForm";
import { Cloud66ConnectionForm } from "./Cloud66ConnectionForm";
import { CloudflareConnectionForm } from "./CloudflareConnectionForm";
import { ConvexConnectionForm } from "./ConvexConnectionForm";
import { CoolifyConnectionForm } from "./CoolifyConnectionForm";
import { DatabricksConnectionForm } from "./DatabricksConnectionForm";
import { DatadogConnectionForm } from "./DatadogConnectionForm";
import { DaytonaConnectionForm } from "./DaytonaConnectionForm";
import { DbtConnectionForm } from "./DbtConnectionForm";
import { DenoDeployConnectionForm } from "./DenoDeployConnectionForm";
import { DevinConnectionForm } from "./DevinConnectionForm";
import { DigiCertConnectionForm } from "./DigiCertConnectionForm";
import { DigitalOceanConnectionForm } from "./DigitalOceanConnectionForm";
import { DNSMadeEasyConnectionForm } from "./DNSMadeEasyConnectionForm";
import { DopplerConnectionForm } from "./DopplerConnectionForm";
import { ExternalInfisicalConnectionForm } from "./ExternalInfisicalConnectionForm";
import { F5BigIpConnectionForm } from "./F5BigIpConnectionForm";
import { FireworksConnectionForm } from "./FireworksConnectionForm";
import { FlyioConnectionForm } from "./FlyioConnectionForm";
import { GcpConnectionForm } from "./GcpConnectionForm";
import { GitHubConnectionForm } from "./GitHubConnectionForm";
import { GitHubIacConnectionForm } from "./GitHubIacConnectionForm";
import { GitHubRadarConnectionForm } from "./GitHubRadarConnectionForm";
import { GitLabConnectionForm } from "./GitLabConnectionForm";
import { GoDaddyConnectionForm } from "./GoDaddyConnectionForm";
import { HasuraCloudConnectionForm } from "./HasuraCloudConnectionForm";
import { HCVaultConnectionForm } from "./HCVaultConnectionForm";
import { HerokuConnectionForm } from "./HerokuAppConnectionForm";
import { HumanitecConnectionForm } from "./HumanitecConnectionForm";
import { ImpervaConnectionForm } from "./ImpervaConnectionForm";
import { IncidentIoConnectionForm } from "./IncidentIoConnectionForm";
import { JenkinsConnectionForm } from "./JenkinsConnectionForm";
import { JiraConnectionForm } from "./JiraConnectionForm";
import { KeeperConnectionForm } from "./KeeperConnectionForm";
import { KempLoadMasterConnectionForm } from "./KempLoadMasterConnectionForm";
import { KubernetesConnectionForm } from "./KubernetesConnectionForm";
import { LaravelForgeConnectionForm } from "./LaravelForgeConnectionForm";
import { LdapConnectionForm } from "./LdapConnectionForm";
import { LinearConnectionForm } from "./LinearConnectionForm";
import { LiteLLMConnectionForm } from "./LiteLLMConnectionForm";
import { MicrosoftIntuneConnectionForm } from "./MicrosoftIntuneConnectionForm";
import { MongoDBConnectionForm } from "./MongoDBConnectionForm";
import { MsSqlConnectionForm } from "./MsSqlConnectionForm";
import { MySqlConnectionForm } from "./MySqlConnectionForm";
import { NetlifyConnectionForm } from "./NetlifyConnectionForm";
import { NetScalerConnectionForm } from "./NetScalerConnectionForm";
import { NorthflankConnectionForm } from "./NorthflankConnectionForm";
import { NutanixPrismCentralConnectionForm } from "./NutanixPrismCentralConnectionForm";
import { OCIConnectionForm } from "./OCIConnectionForm";
import { OctopusDeployConnectionForm } from "./OctopusDeployConnectionForm";
import { OktaConnectionForm } from "./OktaConnectionForm";
import { OnaConnectionForm } from "./OnaConnectionForm";
import { OpenAIConnectionForm } from "./OpenAIConnectionForm";
import { OpenRouterConnectionForm } from "./OpenRouterConnectionForm";
import { OracleDBConnectionForm } from "./OracleDBConnectionForm";
import { OVHConnectionForm } from "./OVHConnectionForm";
import { PaloAltoNetworksConnectionForm } from "./PaloAltoNetworksConnectionForm";
import { PortainerConnectionForm } from "./PortainerConnectionForm";
import { PostgresConnectionForm } from "./PostgresConnectionForm";
import { PowerDnsConnectionForm } from "./PowerDnsConnectionForm";
import { QoveryConnectionForm } from "./QoveryConnectionForm";
import { RailwayConnectionForm } from "./RailwayConnectionForm";
import { RedfishConnectionForm } from "./RedfishConnectionForm";
import { RedisConnectionForm } from "./RedisConnectionForm";
import { RenderConnectionForm } from "./RenderConnectionForm";
import { Rfc2136ConnectionForm } from "./Rfc2136ConnectionForm";
import { RundeckConnectionForm } from "./RundeckConnectionForm";
import { S3CompatibleConnectionForm } from "./S3CompatibleConnectionForm";
import { SalesforceConnectionForm } from "./SalesforceConnectionForm";
import { SentinelOneConnectionForm } from "./SentinelOneConnectionForm";
import { ServiceNowConnectionForm } from "./ServiceNowConnectionForm";
import { SmbConnectionForm } from "./SmbConnectionForm";
import { SnowflakeConnectionForm } from "./SnowflakeConnectionForm";
import { SpaceliftConnectionForm } from "./SpaceliftConnectionForm";
import { SshConnectionForm } from "./SshConnectionForm";
import { StripeConnectionForm } from "./StripeConnectionForm";
import { SupabaseConnectionForm } from "./SupabaseConnectionForm";
import { TeamCityConnectionForm } from "./TeamCityConnectionForm";
import { TerraformCloudConnectionForm } from "./TerraformCloudConnectionForm";
import { TravisCIConnectionForm } from "./TravisCIConnectionForm";
import { TriggerDevConnectionForm } from "./TriggerDevConnectionForm";
import { UltraDNSConnectionForm } from "./UltraDNSConnectionForm";
import { VenafiConnectionForm } from "./VenafiConnectionForm";
import { VenafiTppConnectionForm } from "./VenafiTppConnectionForm";
import { VercelConnectionForm } from "./VercelConnectionForm";
import { WindmillConnectionForm } from "./WindmillConnectionForm";
import { WinRMConnectionForm } from "./WinRMConnectionForm";
import { ZabbixConnectionForm } from "./ZabbixConnectionForm";
import { ZeroSslConnectionForm } from "./ZeroSslConnectionForm";

type AppConnectionFormData = DiscriminativePick<
  TAppConnection,
  | "method"
  | "name"
  | "app"
  | "credentials"
  | "isPlatformManagedCredentials"
  | "isAutoRotationEnabled"
> & {
  rotation?: {
    rotationInterval: number;
    rotateAtUtc: { hours: number; minutes: number };
  };
  configuration?: Record<string, unknown>;
};

const RotationConfirmation = ({
  onConfirm,
  onCancel,
  isSubmitting
}: {
  onConfirm: () => void;
  onCancel: () => void;
  isSubmitting: boolean;
}) => {
  const scopeVariant = useScopeVariant();

  return (
    <div className="p-4">
      <div className="flex flex-col rounded-xs border border-l-2 border-border-control border-l-project bg-surface-hover/80 px-4 py-3">
        <div className="mb-1 flex items-center text-sm">
          <InfoIcon className="mr-1.5 size-4 text-project" />
          Automatic Credential Rotation
        </div>
        <p className="bor mt-1 text-sm text-foreground-soft">
          Enabling automatic credential rotation will give Infisical full control over the lifecycle
          of this credential. Infisical will automatically rotate the credential on the schedule you
          configured and you will no longer be able to manage it manually. The original credential
          provided will be revoked and replaced.
        </p>
      </div>
      <div className="mt-4 flex gap-3">
        <Button
          onClick={onConfirm}
          variant={scopeVariant}
          isPending={isSubmitting}
          isDisabled={isSubmitting}
        >
          I Understand
        </Button>
        <Button variant="ghost" onClick={onCancel} isDisabled={isSubmitting}>
          Cancel
        </Button>
      </div>
    </div>
  );
};

type FormProps = {
  onComplete: (appConnection: TAppConnection) => void;
} & ({ appConnection: TAppConnection } | { app: AppConnection });

type CreateFormProps = FormProps & {
  app: AppConnection;
  projectId?: string;
  projectType?: ProjectType;
};
type UpdateFormProps = FormProps & {
  appConnection: TAppConnection;
};

const CreateForm = ({ app, onComplete, projectId, projectType }: CreateFormProps) => {
  const { layout, onPendingChange } = useAppConnectionForm();
  const [pendingFormData, setPendingFormData] = useState<AppConnectionFormData | null>(null);
  const [isConfirmSubmitting, setIsConfirmSubmitting] = useState(false);
  const createAppConnection = useCreateAppConnection();
  const { name: appName } = APP_CONNECTION_MAP[app];

  const submitForm = async (formData: AppConnectionFormData) => {
    onPendingChange?.(true);
    try {
      const connection = await createAppConnection.mutateAsync({
        ...formData,
        projectId
      });
      if (!isFederatedAppConnection(connection)) {
        createNotification({
          text: `Successfully added ${appName} Connection`,
          type: "success"
        });
      }
      onComplete(connection);
    } finally {
      onPendingChange?.(false);
    }
  };

  const onSubmit = async (formData: AppConnectionFormData) => {
    if (formData.isAutoRotationEnabled) {
      setPendingFormData(formData);
      return;
    }
    await submitForm(formData);
  };

  const renderForm = () => {
    switch (app) {
      case AppConnection.AWS:
        return (
          <AwsConnectionForm onSubmit={onSubmit} projectType={projectType} projectId={projectId} />
        );
      case AppConnection.GitHub:
        return <GitHubConnectionForm projectId={projectId} onSubmit={onSubmit} />;
      case AppConnection.GitHubRadar:
        return <GitHubRadarConnectionForm projectId={projectId} />;
      case AppConnection.GitHubIac:
        return <GitHubIacConnectionForm projectId={projectId} />;
      case AppConnection.GCP:
        return <GcpConnectionForm onSubmit={onSubmit} />;
      case AppConnection.AzureKeyVault:
        return <AzureKeyVaultConnectionForm onSubmit={onSubmit} projectId={projectId} />;
      case AppConnection.AzureAppConfiguration:
        return <AzureAppConfigurationConnectionForm onSubmit={onSubmit} projectId={projectId} />;
      case AppConnection.AzureADCS:
        return <AzureADCSConnectionForm onSubmit={onSubmit} />;
      case AppConnection.ADCS:
        return <AdcsConnectionForm onSubmit={onSubmit} />;
      case AppConnection.WinRM:
        return <WinRMConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Databricks:
        return <DatabricksConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Humanitec:
        return <HumanitecConnectionForm onSubmit={onSubmit} />;
      case AppConnection.TerraformCloud:
        return <TerraformCloudConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Vercel:
        return <VercelConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Postgres:
        return <PostgresConnectionForm onSubmit={onSubmit} />;
      case AppConnection.MsSql:
        return <MsSqlConnectionForm onSubmit={onSubmit} />;
      case AppConnection.MySql:
        return <MySqlConnectionForm onSubmit={onSubmit} />;
      case AppConnection.OracleDB:
        return <OracleDBConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Camunda:
        return <CamundaConnectionForm onSubmit={onSubmit} />;
      case AppConnection.AzureClientSecrets:
        return <AzureClientSecretsConnectionForm onSubmit={onSubmit} projectId={projectId} />;
      case AppConnection.AzureDevOps:
        return <AzureDevOpsConnectionForm onSubmit={onSubmit} projectId={projectId} />;
      case AppConnection.Windmill:
        return <WindmillConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Auth0:
        return <Auth0ConnectionForm onSubmit={onSubmit} />;
      case AppConnection.HCVault:
        return <HCVaultConnectionForm onSubmit={onSubmit} />;
      case AppConnection.LDAP:
        return <LdapConnectionForm onSubmit={onSubmit} />;
      case AppConnection.TeamCity:
        return <TeamCityConnectionForm onSubmit={onSubmit} />;
      case AppConnection.OCI:
        return <OCIConnectionForm onSubmit={onSubmit} />;
      case AppConnection.OnePass:
        return <OnePassConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Heroku:
        return <HerokuConnectionForm onSubmit={onSubmit} projectId={projectId} />;
      case AppConnection.Stripe:
        return <StripeConnectionForm onSubmit={onSubmit} projectId={projectId} />;
      case AppConnection.HasuraCloud:
        return <HasuraCloudConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Render:
        return <RenderConnectionForm onSubmit={onSubmit} />;
      case AppConnection.LaravelForge:
        return <LaravelForgeConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Flyio:
        return <FlyioConnectionForm onSubmit={onSubmit} />;
      case AppConnection.TriggerDev:
        return <TriggerDevConnectionForm onSubmit={onSubmit} />;
      case AppConnection.GitLab:
        return <GitLabConnectionForm onSubmit={onSubmit} projectId={projectId} />;
      case AppConnection.Cloudflare:
        return <CloudflareConnectionForm onSubmit={onSubmit} />;
      case AppConnection.DNSMadeEasy:
        return <DNSMadeEasyConnectionForm onSubmit={onSubmit} />;
      case AppConnection.UltraDNS:
        return <UltraDNSConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Spacelift:
        return <SpaceliftConnectionForm onSubmit={onSubmit} />;
      case AppConnection.S3Compatible:
        return <S3CompatibleConnectionForm onSubmit={onSubmit} />;
      case AppConnection.AzureBlobStorage:
        return <AzureBlobStorageConnectionForm onSubmit={onSubmit} />;
      case AppConnection.AzureDNS:
        return <AzureDNSConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Bitbucket:
        return <BitbucketConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Zabbix:
        return <ZabbixConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Railway:
        return <RailwayConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Checkly:
        return <ChecklyConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Chef:
        return <ChefConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Supabase:
        return <SupabaseConnectionForm onSubmit={onSubmit} />;
      case AppConnection.DigitalOcean:
        return <DigitalOceanConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Netlify:
        return <NetlifyConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Northflank:
        return <NorthflankConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Okta:
        return <OktaConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Redis:
        return <RedisConnectionForm onSubmit={onSubmit} />;
      case AppConnection.MongoDB:
        return <MongoDBConnectionForm onSubmit={onSubmit} />;
      case AppConnection.ClickHouse:
        return <ClickHouseConnectionForm onSubmit={onSubmit} />;
      case AppConnection.OctopusDeploy:
        return <OctopusDeployConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Qovery:
        return <QoveryConnectionForm onSubmit={onSubmit} />;
      case AppConnection.SSH:
        return <SshConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Dbt:
        return <DbtConnectionForm onSubmit={onSubmit} />;
      case AppConnection.SMB:
        return <SmbConnectionForm onSubmit={onSubmit} />;
      case AppConnection.OpenRouter:
        return <OpenRouterConnectionForm onSubmit={onSubmit} />;
      case AppConnection.OpenAI:
        return <OpenAIConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Anthropic:
        return <AnthropicConnectionForm onSubmit={onSubmit} />;
      case AppConnection.LiteLLM:
        return <LiteLLMConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Fireworks:
        return <FireworksConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Devin:
        return <DevinConnectionForm onSubmit={onSubmit} />;
      case AppConnection.SentinelOne:
        return <SentinelOneConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Daytona:
        return <DaytonaConnectionForm onSubmit={onSubmit} />;
      case AppConnection.ServiceNow:
        return <ServiceNowConnectionForm onSubmit={onSubmit} />;
      case AppConnection.DenoDeploy:
        return <DenoDeployConnectionForm onSubmit={onSubmit} />;
      case AppConnection.CircleCI:
        return <CircleCIConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Cloud66:
        return <Cloud66ConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Venafi:
        return <VenafiConnectionForm onSubmit={onSubmit} />;
      case AppConnection.VenafiTpp:
        return <VenafiTppConnectionForm onSubmit={onSubmit} />;
      case AppConnection.AzureEntraId:
        return <AzureEntraIdConnectionForm onSubmit={onSubmit} />;
      case AppConnection.MicrosoftIntune:
        return <MicrosoftIntuneConnectionForm onSubmit={onSubmit} />;
      case AppConnection.ExternalInfisical:
        return <ExternalInfisicalConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Doppler:
        return <DopplerConnectionForm onSubmit={onSubmit} />;
      case AppConnection.NetScaler:
        return <NetScalerConnectionForm onSubmit={onSubmit} />;
      case AppConnection.PaloAltoNetworks:
        return <PaloAltoNetworksConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Keeper:
        return <KeeperConnectionForm onSubmit={onSubmit} />;
      case AppConnection.KempLoadMaster:
        return <KempLoadMasterConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Imperva:
        return <ImpervaConnectionForm onSubmit={onSubmit} />;
      case AppConnection.OVH:
        return <OVHConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Ona:
        return <OnaConnectionForm onSubmit={onSubmit} />;
      case AppConnection.DigiCert:
        return <DigiCertConnectionForm onSubmit={onSubmit} />;
      case AppConnection.GoDaddy:
        return <GoDaddyConnectionForm onSubmit={onSubmit} />;
      case AppConnection.ZeroSSL:
        return <ZeroSslConnectionForm onSubmit={onSubmit} />;
      case AppConnection.TravisCI:
        return <TravisCIConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Salesforce:
        return <SalesforceConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Snowflake:
        return <SnowflakeConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Datadog:
        return <DatadogConnectionForm onSubmit={onSubmit} />;
      case AppConnection.F5BigIp:
        return <F5BigIpConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Redfish:
        return <RedfishConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Jira:
        return <JiraConnectionForm onSubmit={onSubmit} />;
      case AppConnection.IncidentIo:
        return <IncidentIoConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Linear:
        return <LinearConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Convex:
        return <ConvexConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Rundeck:
        return <RundeckConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Portainer:
        return <PortainerConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Jenkins:
        return <JenkinsConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Coolify:
        return <CoolifyConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Buildkite:
        return <BuildkiteConnectionForm onSubmit={onSubmit} />;
      case AppConnection.NutanixPrismCentral:
        return <NutanixPrismCentralConnectionForm onSubmit={onSubmit} />;
      case AppConnection.PowerDns:
        return <PowerDnsConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Rfc2136:
        return <Rfc2136ConnectionForm onSubmit={onSubmit} />;
      case AppConnection.Kubernetes:
        return <KubernetesConnectionForm onSubmit={onSubmit} />;
      default:
        throw new Error(`Unhandled App ${app}`);
    }
  };

  return (
    <>
      {pendingFormData && (
        <RotationConfirmation
          onConfirm={async () => {
            setIsConfirmSubmitting(true);
            try {
              await submitForm(pendingFormData);
            } catch {
              // Error is handled by the mutation's onError handler
            } finally {
              setIsConfirmSubmitting(false);
            }
          }}
          onCancel={() => setPendingFormData(null)}
          isSubmitting={isConfirmSubmitting}
        />
      )}
      <div
        className={
          // eslint-disable-next-line no-nested-ternary
          pendingFormData
            ? "hidden"
            : layout === "dialog"
              ? undefined
              : "flex flex-1 flex-col [&>form]:flex [&>form]:flex-1 [&>form]:flex-col [&>form]:px-4 [&>form]:pt-4"
        }
      >
        {renderForm()}
      </div>
    </>
  );
};

const UpdateForm = ({ appConnection, onComplete }: UpdateFormProps) => {
  const { layout, onPendingChange } = useAppConnectionForm();
  const [pendingFormData, setPendingFormData] = useState<AppConnectionFormData | null>(null);
  const [isConfirmSubmitting, setIsConfirmSubmitting] = useState(false);
  const isFederated = isFederatedAppConnection(appConnection);
  const updateAppConnection = useUpdateAppConnection();
  const { name: appName } = APP_CONNECTION_MAP[appConnection.app];

  const submitForm = async (formData: AppConnectionFormData) => {
    onPendingChange?.(true);
    try {
      const connection = await updateAppConnection.mutateAsync({
        connectionId: appConnection.id,
        ...formData
      });
      createNotification({
        text: isFederated
          ? `Connection ${connection.name} verified`
          : `Successfully updated ${appName} Connection`,
        type: "success"
      });
      onComplete(connection);
    } finally {
      onPendingChange?.(false);
    }
  };

  const onSubmit = async (formData: AppConnectionFormData) => {
    if (formData.isAutoRotationEnabled && !appConnection.isAutoRotationEnabled) {
      setPendingFormData(formData);
      return;
    }
    await submitForm(formData);
  };

  const renderForm = () => {
    switch (appConnection.app) {
      case AppConnection.AWS:
        return (
          <AwsConnectionForm
            appConnection={appConnection}
            onSubmit={onSubmit}
            projectType={appConnection.project?.type}
            projectId={appConnection.projectId}
          />
        );
      case AppConnection.GitHub:
        return (
          <GitHubConnectionForm
            appConnection={appConnection}
            projectId={appConnection.projectId}
            onSubmit={onSubmit}
          />
        );
      case AppConnection.GitHubRadar:
        return (
          <GitHubRadarConnectionForm
            appConnection={appConnection}
            projectId={appConnection.projectId}
          />
        );
      case AppConnection.GitHubIac:
        return (
          <GitHubIacConnectionForm
            appConnection={appConnection}
            projectId={appConnection.projectId}
          />
        );
      case AppConnection.GCP:
        return <GcpConnectionForm appConnection={appConnection} onSubmit={onSubmit} />;
      case AppConnection.AzureKeyVault:
        return (
          <AzureKeyVaultConnectionForm
            appConnection={appConnection}
            onSubmit={onSubmit}
            projectId={appConnection.projectId}
          />
        );
      case AppConnection.AzureAppConfiguration:
        return (
          <AzureAppConfigurationConnectionForm
            appConnection={appConnection}
            onSubmit={onSubmit}
            projectId={appConnection.projectId}
          />
        );
      case AppConnection.AzureADCS:
        return <AzureADCSConnectionForm appConnection={appConnection} onSubmit={onSubmit} />;
      case AppConnection.ADCS:
        return <AdcsConnectionForm appConnection={appConnection} onSubmit={onSubmit} />;
      case AppConnection.WinRM:
        return <WinRMConnectionForm appConnection={appConnection} onSubmit={onSubmit} />;
      case AppConnection.Databricks:
        return <DatabricksConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Humanitec:
        return <HumanitecConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.TerraformCloud:
        return <TerraformCloudConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Vercel:
        return <VercelConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Postgres:
        return <PostgresConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.MsSql:
        return <MsSqlConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.MySql:
        return <MySqlConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.OracleDB:
        return <OracleDBConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Camunda:
        return <CamundaConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.AzureClientSecrets:
        return (
          <AzureClientSecretsConnectionForm
            appConnection={appConnection}
            onSubmit={onSubmit}
            projectId={appConnection.projectId}
          />
        );
      case AppConnection.AzureDevOps:
        return (
          <AzureDevOpsConnectionForm
            appConnection={appConnection}
            onSubmit={onSubmit}
            projectId={appConnection.projectId}
          />
        );
      case AppConnection.Windmill:
        return <WindmillConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Auth0:
        return <Auth0ConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.HCVault:
        return <HCVaultConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.LDAP:
        return <LdapConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.TeamCity:
        return <TeamCityConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.OCI:
        return <OCIConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.OnePass:
        return <OnePassConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Heroku:
        return (
          <HerokuConnectionForm
            onSubmit={onSubmit}
            appConnection={appConnection}
            projectId={appConnection.projectId}
          />
        );
      case AppConnection.Stripe:
        return (
          <StripeConnectionForm
            onSubmit={onSubmit}
            appConnection={appConnection}
            projectId={appConnection.projectId}
          />
        );
      case AppConnection.HasuraCloud:
        return <HasuraCloudConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Render:
        return <RenderConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.LaravelForge:
        return <LaravelForgeConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Flyio:
        return <FlyioConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.TriggerDev:
        return <TriggerDevConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.GitLab:
        return (
          <GitLabConnectionForm
            onSubmit={onSubmit}
            appConnection={appConnection}
            projectId={appConnection.projectId}
          />
        );
      case AppConnection.Cloudflare:
        return <CloudflareConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.DNSMadeEasy:
        return <DNSMadeEasyConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.UltraDNS:
        return <UltraDNSConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Spacelift:
        return <SpaceliftConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.S3Compatible:
        return <S3CompatibleConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.AzureBlobStorage:
        return <AzureBlobStorageConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.AzureDNS:
        return <AzureDNSConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Bitbucket:
        return <BitbucketConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Zabbix:
        return <ZabbixConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Railway:
        return <RailwayConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Checkly:
        return <ChecklyConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Chef:
        return <ChefConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Supabase:
        return <SupabaseConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.DigitalOcean:
        return <DigitalOceanConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Northflank:
        return <NorthflankConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Okta:
        return <OktaConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Redis:
        return <RedisConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.MongoDB:
        return <MongoDBConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.ClickHouse:
        return <ClickHouseConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.OctopusDeploy:
        return <OctopusDeployConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Qovery:
        return <QoveryConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.SSH:
        return <SshConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Dbt:
        return <DbtConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.SMB:
        return <SmbConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.OpenRouter:
        return <OpenRouterConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.OpenAI:
        return <OpenAIConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Anthropic:
        return <AnthropicConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.LiteLLM:
        return <LiteLLMConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Fireworks:
        return <FireworksConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Devin:
        return <DevinConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.SentinelOne:
        return <SentinelOneConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Daytona:
        return <DaytonaConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.ServiceNow:
        return <ServiceNowConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.DenoDeploy:
        return <DenoDeployConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.CircleCI:
        return <CircleCIConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Cloud66:
        return <Cloud66ConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.ExternalInfisical:
        return (
          <ExternalInfisicalConnectionForm onSubmit={onSubmit} appConnection={appConnection} />
        );
      case AppConnection.Doppler:
        return <DopplerConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.NetScaler:
        return <NetScalerConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.PaloAltoNetworks:
        return <PaloAltoNetworksConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Keeper:
        return <KeeperConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.KempLoadMaster:
        return <KempLoadMasterConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Imperva:
        return <ImpervaConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.OVH:
        return <OVHConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Ona:
        return <OnaConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.DigiCert:
        return <DigiCertConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.GoDaddy:
        return <GoDaddyConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.ZeroSSL:
        return <ZeroSslConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.TravisCI:
        return <TravisCIConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Salesforce:
        return <SalesforceConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Snowflake:
        return <SnowflakeConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Datadog:
        return <DatadogConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.F5BigIp:
        return <F5BigIpConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Redfish:
        return <RedfishConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Jira:
        return <JiraConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.IncidentIo:
        return <IncidentIoConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Linear:
        return <LinearConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Convex:
        return <ConvexConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Rundeck:
        return <RundeckConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Portainer:
        return <PortainerConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Jenkins:
        return <JenkinsConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Coolify:
        return <CoolifyConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Buildkite:
        return <BuildkiteConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.NutanixPrismCentral:
        return (
          <NutanixPrismCentralConnectionForm onSubmit={onSubmit} appConnection={appConnection} />
        );
      case AppConnection.PowerDns:
        return <PowerDnsConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Rfc2136:
        return <Rfc2136ConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Kubernetes:
        return <KubernetesConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Venafi:
        return <VenafiConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.VenafiTpp:
        return <VenafiTppConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.Netlify:
        return <NetlifyConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.AzureEntraId:
        return <AzureEntraIdConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      case AppConnection.MicrosoftIntune:
        return <MicrosoftIntuneConnectionForm onSubmit={onSubmit} appConnection={appConnection} />;
      default:
        throw new Error(`Unhandled App ${(appConnection as TAppConnection).app}`);
    }
  };

  return (
    <>
      {pendingFormData && (
        <RotationConfirmation
          onConfirm={async () => {
            setIsConfirmSubmitting(true);
            try {
              await submitForm(pendingFormData);
            } catch {
              // Error is handled by the mutation's onError handler
            } finally {
              setIsConfirmSubmitting(false);
            }
          }}
          onCancel={() => setPendingFormData(null)}
          isSubmitting={isConfirmSubmitting}
        />
      )}
      <div
        className={
          // eslint-disable-next-line no-nested-ternary
          pendingFormData
            ? "hidden"
            : layout === "dialog"
              ? undefined
              : "flex flex-1 flex-col [&>form]:flex [&>form]:flex-1 [&>form]:flex-col [&>form]:px-4 [&>form]:pt-4"
        }
      >
        {renderForm()}
      </div>
    </>
  );
};

type Props = {
  onCancel: () => void;
  onDirtyChange?: (isDirty: boolean) => void;
  onPendingChange?: (isPending: boolean) => void;
  layout?: "sheet" | "dialog";
  isNewConnection?: boolean;
  projectId?: string;
  projectType?: ProjectType;
} & Pick<FormProps, "onComplete"> &
  (
    | { app: AppConnection; appConnection?: undefined }
    | { app?: undefined; appConnection: TAppConnection }
  );
export const AppConnectionForm = ({
  onCancel,
  onDirtyChange,
  onPendingChange,
  layout = "sheet",
  isNewConnection,
  projectId,
  projectType,
  ...props
}: Props) => {
  const { app, appConnection } = props;

  const contextValue = useMemo(
    () => ({ onCancel, onDirtyChange, onPendingChange, layout, isNewConnection }),
    [onCancel, onDirtyChange, onPendingChange, layout, isNewConnection]
  );

  return (
    <AppConnectionFormProvider value={contextValue}>
      {appConnection ? (
        <UpdateForm {...props} appConnection={appConnection} />
      ) : (
        <CreateForm {...props} app={app} projectId={projectId} projectType={projectType} />
      )}
    </AppConnectionFormProvider>
  );
};
