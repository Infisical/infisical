import { z } from "zod";

import { channelFormSchema, TChannelForm, toChannelInput } from "@app/hooks/api/alerts";

import { OnePassSyncDestinationSchema } from "./1password-sync-destination-schema";
import { AwsParameterStoreSyncDestinationSchema } from "./aws-parameter-store-sync-destination-schema";
import { AwsSecretsManagerSyncDestinationSchema } from "./aws-secrets-manager-sync-destination-schema";
import { AzureAppConfigurationSyncDestinationSchema } from "./azure-app-configuration-sync-destination-schema";
import { AzureDevOpsSyncDestinationSchema } from "./azure-devops-sync-destination-schema";
import { AzureEntraIdScimSyncDestinationSchema } from "./azure-entra-id-scim-sync-destination-schema";
import { AzureKeyVaultSyncDestinationSchema } from "./azure-key-vault-sync-destination-schema";
import { BitbucketSyncDestinationSchema } from "./bitbucket-sync-destination-schema";
import { BuildkiteSyncDestinationSchema } from "./buildkite-sync-destination-schema";
import { CamundaSyncDestinationSchema } from "./camunda-sync-destination-schema";
import { ChecklySyncDestinationSchema } from "./checkly-sync-destination-schema";
import { ChefSyncDestinationSchema } from "./chef-sync-destination-schema";
import { CircleCISyncDestinationSchema } from "./circleci-sync-destination-schema";
import { Cloud66SyncDestinationSchema } from "./cloud-66-sync-destination-schema";
import { CloudflarePagesSyncDestinationSchema } from "./cloudflare-pages-sync-destination-schema";
import { CloudflareSecretsStoreSyncDestinationSchema } from "./cloudflare-secrets-store-sync-destination-schema";
import { CloudflareWorkersSyncDestinationSchema } from "./cloudflare-workers-sync-destination-schema";
import { ConvexSyncDestinationSchema } from "./convex-sync-destination-schema";
import { CoolifySyncDestinationSchema } from "./coolify-sync-destination-schema";
import { DatabricksSyncDestinationSchema } from "./databricks-sync-destination-schema";
import { DaytonaSyncDestinationSchema } from "./daytona-sync-destination-schema";
import { DenoDeploySyncDestinationSchema } from "./deno-deploy-sync-destination-schema";
import { DevinSyncDestinationSchema } from "./devin-sync-destination-schema";
import { DigitalOceanAppPlatformSyncDestinationSchema } from "./digital-ocean-app-platform-sync-destination-schema";
import { ExternalInfisicalSyncDestinationSchema } from "./external-infisical-sync-destination-schema";
import { FlyioSyncDestinationSchema } from "./flyio-sync-destination-schema";
import { GcpSyncDestinationSchema } from "./gcp-sync-destination-schema";
import { GitHubSyncDestinationSchema } from "./github-sync-destination-schema";
import { GitlabSyncDestinationSchema } from "./gitlab-sync-destination-schema";
import { HasuraCloudSyncDestinationSchema } from "./hasura-cloud-sync-destination-schema";
import { HCVaultSyncDestinationSchema } from "./hc-vault-sync-destination-schema";
import { HerokuSyncDestinationSchema } from "./heroku-sync-destination-schema";
import { HumanitecSyncDestinationSchema } from "./humanitec-sync-destination-schema";
import { JenkinsSyncDestinationSchema } from "./jenkins-sync-destination-schema";
import { KeeperSyncDestinationSchema } from "./keeper-sync-destination-schema";
import { LaravelForgeSyncDestinationSchema } from "./laravel-forge-sync-destination-schema";
import { NetlifySyncDestinationSchema } from "./netlify-sync-destination-schema";
import { NorthflankSyncDestinationSchema } from "./northflank-sync-destination-schema";
import { OCIVaultSyncDestinationSchema } from "./oci-vault-sync-destination-schema";
import { OctopusDeploySyncDestinationSchema } from "./octopus-deploy-sync-destination-schema";
import { OnaSyncDestinationSchema } from "./ona-sync-destination-schema";
import { OvhSyncDestinationSchema } from "./ovh-sync-destination-schema";
import { PortainerSyncDestinationSchema } from "./portainer-sync-destination-schema";
import { QoverySyncDestinationSchema } from "./qovery-sync-destination-schema";
import { RailwaySyncDestinationSchema } from "./railway-sync-destination-schema";
import { RenderSyncDestinationSchema } from "./render-sync-destination-schema";
import { RundeckSyncDestinationSchema } from "./rundeck-sync-destination-schema";
import { SnowflakeSyncDestinationSchema } from "./snowflake-sync-destination-schema";
import { SpaceliftSyncDestinationSchema } from "./spacelift-sync-destination-schema";
import { SupabaseSyncDestinationSchema } from "./supabase-sync-destination-schema";
import { TeamCitySyncDestinationSchema } from "./teamcity-sync-destination-schema";
import { TerraformCloudSyncDestinationSchema } from "./terraform-cloud-destination-schema";
import { TravisCISyncDestinationSchema } from "./travis-ci-sync-destination-schema";
import { TriggerDevSyncDestinationSchema } from "./trigger-dev-sync-destination-schema";
import { VercelSyncDestinationSchema } from "./vercel-sync-destination-schema";
import { WindmillSyncDestinationSchema } from "./windmill-sync-destination-schema";
import { ZabbixSyncDestinationSchema } from "./zabbix-sync-destination-schema";

export const SecretSyncUnionSchema = z.discriminatedUnion("destination", [
  AwsParameterStoreSyncDestinationSchema,
  AwsSecretsManagerSyncDestinationSchema,
  GitHubSyncDestinationSchema,
  GcpSyncDestinationSchema,
  AzureKeyVaultSyncDestinationSchema,
  AzureAppConfigurationSyncDestinationSchema,
  AzureDevOpsSyncDestinationSchema,
  DatabricksSyncDestinationSchema,
  HumanitecSyncDestinationSchema,
  TerraformCloudSyncDestinationSchema,
  CamundaSyncDestinationSchema,
  VercelSyncDestinationSchema,
  WindmillSyncDestinationSchema,
  HCVaultSyncDestinationSchema,
  TeamCitySyncDestinationSchema,
  OCIVaultSyncDestinationSchema,
  OnePassSyncDestinationSchema,
  HerokuSyncDestinationSchema,
  RenderSyncDestinationSchema,
  FlyioSyncDestinationSchema,
  GitlabSyncDestinationSchema,
  CloudflarePagesSyncDestinationSchema,
  CloudflareWorkersSyncDestinationSchema,
  CloudflareSecretsStoreSyncDestinationSchema,
  ConvexSyncDestinationSchema,
  SupabaseSyncDestinationSchema,
  RundeckSyncDestinationSchema,
  PortainerSyncDestinationSchema,
  ZabbixSyncDestinationSchema,
  RailwaySyncDestinationSchema,
  ChecklySyncDestinationSchema,
  DigitalOceanAppPlatformSyncDestinationSchema,
  NetlifySyncDestinationSchema,
  NorthflankSyncDestinationSchema,
  OctopusDeploySyncDestinationSchema,
  BitbucketSyncDestinationSchema,
  LaravelForgeSyncDestinationSchema,
  ChefSyncDestinationSchema,
  CircleCISyncDestinationSchema,
  AzureEntraIdScimSyncDestinationSchema,
  ExternalInfisicalSyncDestinationSchema,
  OvhSyncDestinationSchema,
  DevinSyncDestinationSchema,
  OnaSyncDestinationSchema,
  TravisCISyncDestinationSchema,
  SnowflakeSyncDestinationSchema,
  TriggerDevSyncDestinationSchema,
  HasuraCloudSyncDestinationSchema,
  QoverySyncDestinationSchema,
  Cloud66SyncDestinationSchema,
  DaytonaSyncDestinationSchema,
  DenoDeploySyncDestinationSchema,
  KeeperSyncDestinationSchema,
  SpaceliftSyncDestinationSchema,
  JenkinsSyncDestinationSchema,
  CoolifySyncDestinationSchema,
  BuildkiteSyncDestinationSchema
]);

const FailureAlertChannelsSchema = z
  .array(channelFormSchema)
  .min(1, "At least one channel is required");

type TSavedFailureAlert = {
  enabled: boolean;
  channels: TChannelForm[];
};

export const serializeFailureAlertChannels = (channels: TChannelForm[]) =>
  JSON.stringify(channels.map(toChannelInput));

// Channels are only checked while the alert is on, so a hidden, half-filled channel can't block
// saving the sync. A saved alert the user left untouched isn't checked either: recipient cleanup
// can leave it with an empty, disabled channel, and saving the sync doesn't send the alert again.
const buildFailureAlertSchema = (savedAlert?: TSavedFailureAlert) => {
  const savedChannels = savedAlert ? serializeFailureAlertChannels(savedAlert.channels) : undefined;

  return z
    .object({
      isFailureAlertEnabled: z.boolean(),
      channels: z.custom<TChannelForm[]>()
    })
    .superRefine(({ isFailureAlertEnabled, channels }, ctx) => {
      if (!isFailureAlertEnabled) return;
      if (savedAlert?.enabled && savedChannels === serializeFailureAlertChannels(channels)) {
        return;
      }

      const result = FailureAlertChannelsSchema.safeParse(channels);
      if (result.success) return;

      result.error.issues.forEach((issue) => {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: issue.message,
          path: ["channels", ...issue.path]
        });
      });
    });
};

export const SecretSyncFormSchema = (savedFailureAlert?: TSavedFailureAlert) =>
  z.intersection(SecretSyncUnionSchema, buildFailureAlertSchema(savedFailureAlert));

export const UpdateSecretSyncFormSchema = SecretSyncFormSchema;

export type TSecretSyncForm = z.infer<ReturnType<typeof SecretSyncFormSchema>>;

export const getSecretSyncDestinationConfig = (
  destination: TSecretSyncForm["destination"],
  config: unknown
) => {
  const schema = SecretSyncUnionSchema.optionsMap.get(destination)?.shape.destinationConfig;
  const result = schema?.safeParse(config);
  return result?.success ? result.data : undefined;
};
