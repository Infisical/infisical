import {
  COOLIFY_RESOURCE_TYPE_LABELS,
  COOLIFY_SYNC_SCOPE_LABELS,
  getGitHubSyncSecretTypeName,
  JENKINS_SYNC_SCOPE_LABELS
} from "@app/helpers/secretSyncs";
import { TerraformCloudSyncScope } from "@app/hooks/api/appConnections/terraform-cloud";
import { ZabbixSyncScope } from "@app/hooks/api/appConnections/zabbix";
import { SecretSync, TSecretSync } from "@app/hooks/api/secretSyncs";
import { CloudflareWorkersSyncScope } from "@app/hooks/api/secretSyncs/types/cloudflare-workers-sync";
import { CoolifySyncScope } from "@app/hooks/api/secretSyncs/types/coolify-sync";
import { GcpSyncScope } from "@app/hooks/api/secretSyncs/types/gcp-sync";
import {
  GitHubSyncScope,
  GitHubSyncSecretType,
  GitHubSyncVisibility
} from "@app/hooks/api/secretSyncs/types/github-sync";
import { GitLabSyncScope } from "@app/hooks/api/secretSyncs/types/gitlab-sync";
import { HumanitecSyncScope } from "@app/hooks/api/secretSyncs/types/humanitec-sync";
import { JenkinsSyncScope } from "@app/hooks/api/secretSyncs/types/jenkins-sync";
import { OctopusDeploySyncScope } from "@app/hooks/api/secretSyncs/types/octopus-deploy-sync";
import { RenderSyncScope } from "@app/hooks/api/secretSyncs/types/render-sync";
import { VercelSyncScope } from "@app/hooks/api/secretSyncs/types/vercel-sync";

// This functional ensures parity across what is displayed in the destination column
// and the values used when search filtering
export const getSecretSyncDestinationColValues = (secretSync: TSecretSync) => {
  let primaryText: string;
  let secondaryText: string | undefined;

  const { destination, destinationConfig } = secretSync;

  switch (destination) {
    case SecretSync.AWSParameterStore:
      primaryText = destinationConfig.path;
      secondaryText = destinationConfig.region;
      break;
    case SecretSync.AWSSecretsManager:
      primaryText = destinationConfig.region;
      secondaryText = destinationConfig.mappingBehavior;
      break;
    case SecretSync.GitHub:
      switch (destinationConfig.scope) {
        case GitHubSyncScope.Organization:
          primaryText = destinationConfig.org;
          if (destinationConfig.visibility === GitHubSyncVisibility.Selected) {
            secondaryText = `Organization - ${destinationConfig.selectedRepositoryIds?.length ?? 0} Repositories`;
          } else {
            secondaryText = `Organization - ${destinationConfig.visibility} Repositories`;
          }
          break;
        case GitHubSyncScope.Repository:
          primaryText = `${destinationConfig.owner}/${destinationConfig.repo}`;
          secondaryText = "Repository";
          break;
        case GitHubSyncScope.RepositoryEnvironment:
          primaryText = `${destinationConfig.owner}/${destinationConfig.repo}`;
          secondaryText = `Environment - ${destinationConfig.env}`;
          break;
        default:
          throw new Error(`Unhandled GitHub Scope Destination Col Values ${destination}`);
      }
      if (
        destinationConfig.secretType &&
        destinationConfig.secretType !== GitHubSyncSecretType.Actions
      ) {
        secondaryText = `${getGitHubSyncSecretTypeName(destinationConfig.secretType)} - ${secondaryText}`;
      }
      break;
    case SecretSync.GCPSecretManager:
      primaryText = destinationConfig.projectId;
      if (destinationConfig.scope === GcpSyncScope.Global) {
        const regions = destinationConfig.userReplicaLocationIds?.length
          ? destinationConfig.userReplicaLocationIds.join(", ")
          : destinationConfig.locationId;
        secondaryText = regions ? `Global - ${regions}` : "Global";
      } else {
        secondaryText = destinationConfig.locationId;
      }
      break;
    case SecretSync.AzureKeyVault:
      primaryText = destinationConfig.vaultBaseUrl;
      break;
    case SecretSync.AzureAppConfiguration:
      primaryText = destinationConfig.configurationUrl;
      if (destinationConfig.label) {
        secondaryText = `Label - ${destinationConfig.label}`;
      }
      break;
    case SecretSync.Databricks:
      primaryText = destinationConfig.scope;
      break;
    case SecretSync.Humanitec:
      switch (destinationConfig.scope) {
        case HumanitecSyncScope.Application:
          primaryText = destinationConfig.app;
          break;
        case HumanitecSyncScope.Environment:
          primaryText = `${destinationConfig.app} / ${destinationConfig.env}`;
          break;
        default:
          throw new Error(`Unhandled Humanitec Scope Destination Col Values ${destination}`);
      }
      secondaryText = `Organization - ${destinationConfig.org}`;
      break;
    case SecretSync.TerraformCloud:
      primaryText = destinationConfig.org;
      if (destinationConfig.scope === TerraformCloudSyncScope.VariableSet) {
        secondaryText = destinationConfig.variableSetName;
      } else {
        secondaryText = destinationConfig.workspaceName;
      }
      break;
    case SecretSync.Camunda:
      primaryText = destinationConfig.clusterName ?? destinationConfig.clusterUUID;
      secondaryText = "Cluster";
      break;
    case SecretSync.Vercel:
      if (destinationConfig.scope === VercelSyncScope.Team) {
        primaryText = destinationConfig.teamName || destinationConfig.teamId;
        const envLabels = destinationConfig.targetEnvironments.map(
          (env) => env.charAt(0).toUpperCase() + env.slice(1)
        );
        if (destinationConfig.applyToAllCustomEnvironments) {
          envLabels.push("All Custom Environments");
        }
        secondaryText = envLabels.join(", ") || "All Custom Environments";
      } else {
        primaryText = destinationConfig.appName || destinationConfig.app;
        secondaryText = destinationConfig.env;
      }
      break;
    case SecretSync.Windmill:
      primaryText = destinationConfig.workspace;
      secondaryText = destinationConfig.path;
      break;
    case SecretSync.HCVault:
      primaryText = destinationConfig.mount;
      secondaryText = destinationConfig.path;
      break;
    case SecretSync.TeamCity:
      primaryText = destinationConfig.project;
      secondaryText = destinationConfig.buildConfig;
      break;
    case SecretSync.OCIVault:
      primaryText = destinationConfig.compartmentOcid;
      secondaryText = destinationConfig.vaultOcid;
      break;
    case SecretSync.OnePass:
      primaryText = destinationConfig.vaultId;
      secondaryText = "Vault ID";
      break;
    case SecretSync.AzureDevOps:
      primaryText = destinationConfig.devopsProjectName || destinationConfig.devopsProjectId;
      secondaryText = destinationConfig.devopsProjectName
        ? destinationConfig.devopsProjectId
        : "Project ID";
      break;
    case SecretSync.Heroku:
      primaryText = destinationConfig.appName;
      secondaryText = destinationConfig.app;
      break;
    case SecretSync.Render:
      if (destinationConfig.scope === RenderSyncScope.Service) {
        primaryText = destinationConfig.serviceName ?? destinationConfig.serviceId;
        secondaryText = "Service";
      } else {
        primaryText =
          destinationConfig.environmentGroupName ?? destinationConfig.environmentGroupId;
        secondaryText = "Environment Group";
      }

      break;
    case SecretSync.Flyio:
      primaryText = destinationConfig.appId;
      secondaryText = "App";
      break;
    case SecretSync.GitLab:
      if (destinationConfig.scope === GitLabSyncScope.Project) {
        primaryText = destinationConfig.projectName;
        secondaryText = destinationConfig.projectId;
      } else if (destinationConfig.scope === GitLabSyncScope.Group) {
        primaryText = destinationConfig.groupName;
        secondaryText = destinationConfig.groupId;
      } else {
        throw new Error(`Unhandled GitLab Scope Destination Col Values ${destination}`);
      }
      break;
    case SecretSync.CloudflarePages:
      primaryText = destinationConfig.projectName;
      secondaryText = destinationConfig.environment;
      break;
    case SecretSync.CloudflareWorkers:
      primaryText = destinationConfig.scriptId;
      if (destinationConfig.scope === CloudflareWorkersSyncScope.Build) {
        secondaryText = "Build variables";
      } else {
        secondaryText = destinationConfig.previewName
          ? `Preview: ${destinationConfig.previewName}`
          : "Script ID";
      }
      break;
    case SecretSync.Convex:
      primaryText = destinationConfig.deploymentName;
      secondaryText = "Convex Deployment";
      break;
    case SecretSync.CloudflareSecretsStore:
      primaryText = destinationConfig.storeName || destinationConfig.storeId;
      secondaryText = "Secrets Store";
      break;
    case SecretSync.Zabbix:
      if (destinationConfig.scope === ZabbixSyncScope.Host) {
        primaryText = destinationConfig.hostName;
        secondaryText = destinationConfig.hostId;
      } else if (destinationConfig.scope === ZabbixSyncScope.Global) {
        primaryText = "Global";
        secondaryText = "";
      } else {
        throw new Error(`Unhandled Zabbix Scope Destination Col Values ${destination}`);
      }
      break;
    case SecretSync.Railway:
      primaryText = destinationConfig.projectName;
      secondaryText = "Railway Project";
      break;
    case SecretSync.HasuraCloud:
      primaryText = destinationConfig.projectName || destinationConfig.projectId;
      secondaryText = "Hasura Cloud Project";
      break;
    case SecretSync.Checkly:
      primaryText = destinationConfig.accountName || destinationConfig.accountId;
      secondaryText = destinationConfig.groupName || destinationConfig.groupId || "Checkly Account";
      break;
    case SecretSync.Supabase:
      primaryText = destinationConfig.projectName;
      secondaryText = "Supabase Project";
      break;
    case SecretSync.Rundeck:
      primaryText = destinationConfig.project;
      secondaryText = destinationConfig.path;
      break;
    case SecretSync.Portainer:
      primaryText = `Stack #${destinationConfig.stackId}`;
      secondaryText = `Environment #${destinationConfig.environmentId}`;
      break;
    case SecretSync.DigitalOceanAppPlatform:
      primaryText = destinationConfig.appName;
      secondaryText = "Digital Ocean App";
      break;
    case SecretSync.Netlify:
      primaryText = destinationConfig.siteName || destinationConfig.siteId || "All Sites";
      secondaryText = destinationConfig.accountName || destinationConfig.accountId;
      break;
    case SecretSync.Bitbucket:
      primaryText = destinationConfig.workspaceSlug;
      secondaryText = destinationConfig.repositorySlug;
      break;
    case SecretSync.Northflank:
      primaryText = destinationConfig.projectName || destinationConfig.projectId;
      secondaryText = destinationConfig.secretGroupName || destinationConfig.secretGroupId;
      break;
    case SecretSync.LaravelForge:
      primaryText = destinationConfig.siteName || destinationConfig.siteId;
      secondaryText = destinationConfig.orgName || destinationConfig.orgSlug;
      break;
    case SecretSync.Chef:
      primaryText = destinationConfig.dataBagName;
      secondaryText = destinationConfig.dataBagItemName;
      break;
    case SecretSync.OctopusDeploy:
      primaryText = destinationConfig.scope;
      if (destinationConfig.scope === OctopusDeploySyncScope.Project) {
        primaryText = destinationConfig.projectName || destinationConfig.projectId;
      }
      secondaryText = destinationConfig.spaceName || destinationConfig.spaceId;
      break;
    case SecretSync.CircleCI:
      primaryText = destinationConfig.projectName;
      secondaryText = "Project";
      break;
    case SecretSync.AzureEntraIdScim:
      primaryText =
        destinationConfig.servicePrincipalDisplayName || destinationConfig.servicePrincipalId;
      secondaryText = "SCIM Service Principal";
      break;
    case SecretSync.ExternalInfisical:
      primaryText = destinationConfig.projectId;
      secondaryText = `${destinationConfig.environment} - ${destinationConfig.secretPath}`;
      break;
    case SecretSync.OVH:
      primaryText = destinationConfig.path;
      secondaryText = "OVH Secret Manager";
      break;
    case SecretSync.Devin:
      primaryText = destinationConfig.orgId;
      secondaryText = "Organization";
      break;
    case SecretSync.Ona:
      primaryText = destinationConfig.projectName || destinationConfig.projectId;
      secondaryText = "Ona Project";
      break;
    case SecretSync.TravisCI:
      primaryText = destinationConfig.repositorySlug;
      secondaryText = destinationConfig.branch
        ? `Branch - ${destinationConfig.branch}`
        : "Repository";
      break;
    case SecretSync.Snowflake:
      primaryText = destinationConfig.database;
      secondaryText = `Schema - ${destinationConfig.schema}`;
      break;
    case SecretSync.TriggerDev:
      primaryText = destinationConfig.projectRef;
      secondaryText = `Environment - ${destinationConfig.environment}`;
      break;
    case SecretSync.Qovery:
      primaryText = destinationConfig.projectName || destinationConfig.projectId;
      secondaryText = destinationConfig.environmentName
        ? `Environment - ${destinationConfig.environmentName}`
        : "Project";
      break;
    case SecretSync.Cloud66:
      primaryText = destinationConfig.stackName;
      secondaryText = "Stack";
      break;
    case SecretSync.Daytona:
      primaryText = secretSync.connection.name;
      secondaryText = "Daytona Organization";
      break;
    case SecretSync.Keeper:
      primaryText = destinationConfig.folderName || destinationConfig.folderUid;
      secondaryText = "Shared Folder";
      break;
    case SecretSync.Spacelift:
      primaryText = destinationConfig.contextName;
      secondaryText =
        destinationConfig.configType === "environment-variable"
          ? "environment variables"
          : "file mount";
      break;
    case SecretSync.Jenkins:
      primaryText =
        destinationConfig.scope === JenkinsSyncScope.Folder
          ? destinationConfig.folderPath
          : JENKINS_SYNC_SCOPE_LABELS[JenkinsSyncScope.Global];
      secondaryText = "Credentials";
      break;
    case SecretSync.Coolify:
      primaryText = destinationConfig.resourceName;
      secondaryText =
        destinationConfig.scope === CoolifySyncScope.Preview
          ? `${COOLIFY_RESOURCE_TYPE_LABELS[destinationConfig.resourceType]} (${COOLIFY_SYNC_SCOPE_LABELS[CoolifySyncScope.Preview]})`
          : COOLIFY_RESOURCE_TYPE_LABELS[destinationConfig.resourceType];
      break;
    case SecretSync.Buildkite:
      primaryText = destinationConfig.clusterName;
      secondaryText = destinationConfig.organizationSlug;
      break;
    default:
      throw new Error(`Unhandled Destination Col Values ${destination}`);
  }

  return {
    primaryText,
    secondaryText
  };
};
