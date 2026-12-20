import { CoolifyResourceType } from "@app/hooks/api/appConnections/coolify/types";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  SecretSync,
  SecretSyncImportBehavior,
  SecretSyncInitialSyncBehavior
} from "@app/hooks/api/secretSyncs";
import { CloudflarePagesVariableType } from "@app/hooks/api/secretSyncs/types/cloudflare-pages-sync";
import { CloudflareSecretsStoreScope } from "@app/hooks/api/secretSyncs/types/cloudflare-secrets-store-sync";
import {
  CloudflareWorkersSyncScope,
  CloudflareWorkersVariableType
} from "@app/hooks/api/secretSyncs/types/cloudflare-workers-sync";
import { CoolifySyncScope } from "@app/hooks/api/secretSyncs/types/coolify-sync";
import { GcpSyncScope } from "@app/hooks/api/secretSyncs/types/gcp-sync";
import { GitHubSyncSecretType } from "@app/hooks/api/secretSyncs/types/github-sync";
import { HumanitecSyncScope } from "@app/hooks/api/secretSyncs/types/humanitec-sync";
import { JenkinsSyncScope } from "@app/hooks/api/secretSyncs/types/jenkins-sync";
import { RenderSyncScope } from "@app/hooks/api/secretSyncs/types/render-sync";

export const SECRET_SYNC_MAP: Record<
  SecretSync,
  {
    name: string;
    image: string;
    category: string;
    description: string;
    aliases?: string[];
  }
> = {
  [SecretSync.AWSParameterStore]: {
    name: "AWS Parameter Store",
    image: "Amazon Web Services.png",
    category: "AWS",
    description: "Hierarchical parameter store on AWS Systems Manager."
  },
  [SecretSync.AWSSecretsManager]: {
    name: "AWS Secrets Manager",
    image: "Amazon Web Services.png",
    category: "AWS",
    description: "Managed secret rotation and audit on AWS."
  },
  [SecretSync.GitHub]: {
    name: "GitHub",
    image: "GitHub.png",
    category: "CI/CD",
    description: "Actions, Dependabot, or Codespaces secrets for a repository or organization."
  },
  [SecretSync.GCPSecretManager]: {
    name: "GCP Secret Manager",
    image: "Google Cloud Platform.png",
    category: "GOOGLE CLOUD",
    description: "Versioned secret storage on Google Cloud."
  },
  [SecretSync.AzureKeyVault]: {
    name: "Azure Key Vault",
    image: "Microsoft Azure.png",
    category: "AZURE",
    description: "Cloud-managed keys, secrets, and certificates."
  },
  [SecretSync.AzureAppConfiguration]: {
    name: "Azure App Configuration",
    image: "Microsoft Azure.png",
    category: "AZURE",
    description: "Centralized app settings on Microsoft Azure."
  },
  [SecretSync.AzureDevOps]: {
    name: "Azure DevOps",
    image: "Microsoft Azure.png",
    category: "AZURE",
    description: "Pipeline variables for Azure DevOps projects."
  },
  [SecretSync.Databricks]: {
    name: "Databricks",
    image: "Databricks.png",
    category: "DATA",
    description: "Workspace secret scopes for jobs and notebooks."
  },
  [SecretSync.Humanitec]: {
    name: "Humanitec",
    image: "Humanitec.png",
    category: "PLATFORM",
    description: "Application or environment-level shared values."
  },
  [SecretSync.TerraformCloud]: {
    name: "Terraform Cloud",
    image: "Terraform Cloud.png",
    category: "INFRASTRUCTURE",
    description: "Variables for Terraform Cloud workspaces."
  },
  [SecretSync.Camunda]: {
    name: "Camunda",
    image: "Camunda.png",
    category: "PLATFORM",
    description: "Cluster secrets for Camunda Platform 8."
  },
  [SecretSync.Vercel]: {
    name: "Vercel",
    image: "Vercel.png",
    category: "HOSTING",
    description: "Push environment variables to Vercel projects."
  },
  [SecretSync.Windmill]: {
    name: "Windmill",
    image: "Windmill.png",
    category: "PLATFORM",
    description: "Workspace variables for Windmill scripts and flows."
  },
  [SecretSync.HCVault]: {
    name: "Hashicorp Vault",
    image: "Vault.png",
    category: "SELF-HOSTED",
    description: "KV v1 or v2 engine on a Vault instance you manage."
  },
  [SecretSync.TeamCity]: {
    name: "TeamCity",
    image: "TeamCity.png",
    category: "CI/CD",
    description: "Project parameters in JetBrains TeamCity."
  },
  [SecretSync.OCIVault]: {
    name: "OCI Vault",
    image: "Oracle.png",
    category: "ORACLE",
    description: "Secret vault on Oracle Cloud Infrastructure."
  },
  [SecretSync.OnePass]: {
    name: "1Password",
    image: "1Password.png",
    category: "PASSWORD MANAGER",
    description: "Items in a 1Password vault."
  },
  [SecretSync.Heroku]: {
    name: "Heroku",
    image: "Heroku.png",
    category: "HOSTING",
    description: "Config vars for Heroku applications."
  },
  [SecretSync.Render]: {
    name: "Render",
    image: "Render.png",
    category: "HOSTING",
    description: "Environment variables for Render services."
  },
  [SecretSync.Flyio]: {
    name: "Fly.io",
    image: "Flyio.svg",
    category: "HOSTING",
    description: "Secrets for Fly.io apps."
  },
  [SecretSync.GitLab]: {
    name: "GitLab",
    image: "GitLab.png",
    category: "CI/CD",
    description: "Project or group-level CI/CD variables."
  },
  [SecretSync.CloudflarePages]: {
    name: "Cloudflare Pages",
    image: "Cloudflare.png",
    category: "HOSTING",
    description: "Environment variables for Cloudflare Pages."
  },
  [SecretSync.CloudflareWorkers]: {
    name: "Cloudflare Workers",
    image: "Cloudflare.png",
    category: "HOSTING",
    description: "Secrets bound to Cloudflare Workers."
  },
  [SecretSync.CloudflareSecretsStore]: {
    name: "Cloudflare Secrets Store",
    image: "Cloudflare.png",
    category: "SECRETS",
    description: "Account-level secrets for Cloudflare Workers and AI Gateway."
  },
  [SecretSync.Convex]: {
    name: "Convex",
    image: "Convex.png",
    category: "PLATFORM",
    description: "Environment variables for Convex deployments."
  },
  [SecretSync.Zabbix]: {
    name: "Zabbix",
    image: "Zabbix.png",
    category: "MONITORING",
    description: "Macros for Zabbix monitoring templates."
  },
  [SecretSync.Railway]: {
    name: "Railway",
    image: "Railway.png",
    category: "HOSTING",
    description: "Service variables on Railway."
  },
  [SecretSync.Checkly]: {
    name: "Checkly",
    image: "Checkly.png",
    category: "MONITORING",
    description: "Environment variables for Checkly monitors."
  },
  [SecretSync.Supabase]: {
    name: "Supabase",
    image: "Supabase.png",
    category: "DATA",
    description: "Project secrets for Supabase."
  },
  [SecretSync.Rundeck]: {
    name: "Rundeck",
    image: "Rundeck.svg",
    category: "CI/CD",
    description: "Job and project secrets for Rundeck Key Storage."
  },
  [SecretSync.Portainer]: {
    name: "Portainer",
    image: "Portainer.png",
    category: "INFRASTRUCTURE",
    description: "Stack environment variables for Portainer."
  },
  [SecretSync.DigitalOceanAppPlatform]: {
    name: "Digital Ocean App Platform",
    image: "Digital Ocean.png",
    category: "HOSTING",
    description: "App-level environment variables on DigitalOcean."
  },
  [SecretSync.Netlify]: {
    name: "Netlify",
    image: "Netlify.png",
    category: "HOSTING",
    description: "Site-level environment variables."
  },
  [SecretSync.Bitbucket]: {
    name: "Bitbucket",
    image: "Bitbucket.png",
    category: "CI/CD",
    description: "Repository and deployment variables on Bitbucket."
  },
  [SecretSync.Northflank]: {
    name: "Northflank",
    image: "Northflank.png",
    category: "HOSTING",
    description: "Secret groups for Northflank projects."
  },
  [SecretSync.LaravelForge]: {
    name: "Laravel Forge",
    image: "Laravel Forge.png",
    category: "HOSTING",
    description: "Environment file values on Laravel Forge."
  },
  [SecretSync.Chef]: {
    name: "Chef",
    image: "Chef.png",
    category: "INFRASTRUCTURE",
    description: "Data bags for Chef Infra."
  },
  [SecretSync.OctopusDeploy]: {
    name: "Octopus Deploy",
    image: "Octopus Deploy.png",
    category: "CI/CD",
    description: "Project variables in Octopus Deploy."
  },
  [SecretSync.CircleCI]: {
    name: "CircleCI",
    image: "CircleCI.png",
    category: "CI/CD",
    description: "Project or context environment variables."
  },
  [SecretSync.AzureEntraIdScim]: {
    name: "Azure Entra ID SCIM",
    image: "Microsoft Azure.png",
    category: "AZURE",
    description: "SCIM provisioning tokens for Azure Entra ID Enterprise Applications."
  },
  [SecretSync.ExternalInfisical]: {
    name: "Infisical",
    image: "Infisical.png",
    category: "SECRETS",
    description: "Secrets in another Infisical instance."
  },
  [SecretSync.OVH]: {
    name: "OVHcloud",
    image: "OVH.png",
    category: "CLOUD",
    description: "Secret vault on OVHcloud."
  },
  [SecretSync.Devin]: {
    name: "Devin",
    image: "Devin.png",
    category: "AI",
    description: "Organization secrets for Devin agents."
  },
  [SecretSync.Ona]: {
    name: "Ona",
    image: "Ona.png",
    category: "AI",
    description: "Project-level environment variables on Ona.",
    aliases: ["gitpod"]
  },
  [SecretSync.TravisCI]: {
    name: "Travis CI",
    image: "Travis CI.png",
    category: "CI/CD",
    description: "Repository environment variables on Travis CI."
  },
  [SecretSync.Snowflake]: {
    name: "Snowflake",
    image: "Snowflake.png",
    category: "DATA",
    description: "Secret objects in a Snowflake account."
  },
  [SecretSync.TriggerDev]: {
    name: "Trigger.dev",
    image: "TriggerDev.png",
    category: "HOSTING",
    description: "Environment variables for Trigger.dev projects."
  },
  [SecretSync.HasuraCloud]: {
    name: "Hasura Cloud",
    image: "Hasura.svg",
    category: "PLATFORM",
    description: "Environment variables for Hasura Cloud tenants."
  },
  [SecretSync.Qovery]: {
    name: "Qovery",
    image: "Qovery.png",
    category: "HOSTING",
    description: "Environment secrets and variables for Qovery projects."
  },
  [SecretSync.Cloud66]: {
    name: "Cloud 66",
    image: "Cloud 66.png",
    category: "HOSTING",
    description: "Environment variables for Cloud 66 stacks."
  },
  [SecretSync.Spacelift]: {
    name: "Spacelift",
    image: "Spacelift.png",
    category: "INFRASTRUCTURE",
    description: "Environment variables or file mounts for Spacelift contexts."
  },
  [SecretSync.Daytona]: {
    name: "Daytona",
    image: "Daytona.png",
    category: "PLATFORM",
    description: "Organization secrets for Daytona sandboxes."
  },
  [SecretSync.Keeper]: {
    name: "Keeper Password Manager",
    image: "Keeper.png",
    category: "PASSWORD MANAGER",
    description: "Login records in a Keeper Password Manager shared folder."
  },
  [SecretSync.Jenkins]: {
    name: "Jenkins",
    image: "Jenkins.png",
    category: "CI/CD",
    description: "Secret text credentials in Jenkins global or folder stores."
  },
  [SecretSync.Coolify]: {
    name: "Coolify",
    image: "Coolify.png",
    category: "HOSTING",
    description: "Environment variables for Coolify applications, services and databases."
  },
  [SecretSync.Buildkite]: {
    name: "Buildkite",
    image: "Buildkite.png",
    category: "CI/CD",
    description: "Secrets in a Buildkite cluster."
  }
};

// A folder's path relative to a sync's source folder, eg "api/payments" for "/backend/api/payments"
// synced from "/backend", and "" for the source folder itself.
export const getSecretSyncRelativeFolder = (path: string, secretPath: string) =>
  path.split("/").filter(Boolean).slice(secretPath.split("/").filter(Boolean).length).join("/");

export const applySecretSyncKeySchema = (
  schema: string | undefined,
  key: string,
  environment: string
) =>
  schema ? schema.replaceAll("{{secretKey}}", key).replaceAll("{{environment}}", environment) : key;

export const POPULAR_SECRET_SYNCS: SecretSync[] = [
  SecretSync.AWSParameterStore,
  SecretSync.GCPSecretManager,
  SecretSync.Vercel,
  SecretSync.GitHub
];

export const SECRET_SYNC_CONNECTION_MAP: Record<SecretSync, AppConnection> = {
  [SecretSync.AWSParameterStore]: AppConnection.AWS,
  [SecretSync.AWSSecretsManager]: AppConnection.AWS,
  [SecretSync.GitHub]: AppConnection.GitHub,
  [SecretSync.GCPSecretManager]: AppConnection.GCP,
  [SecretSync.AzureKeyVault]: AppConnection.AzureKeyVault,
  [SecretSync.AzureAppConfiguration]: AppConnection.AzureAppConfiguration,
  [SecretSync.AzureDevOps]: AppConnection.AzureDevOps,
  [SecretSync.Databricks]: AppConnection.Databricks,
  [SecretSync.Humanitec]: AppConnection.Humanitec,
  [SecretSync.TerraformCloud]: AppConnection.TerraformCloud,
  [SecretSync.Camunda]: AppConnection.Camunda,
  [SecretSync.Vercel]: AppConnection.Vercel,
  [SecretSync.Windmill]: AppConnection.Windmill,
  [SecretSync.HCVault]: AppConnection.HCVault,
  [SecretSync.TeamCity]: AppConnection.TeamCity,
  [SecretSync.OCIVault]: AppConnection.OCI,
  [SecretSync.OnePass]: AppConnection.OnePass,
  [SecretSync.Heroku]: AppConnection.Heroku,
  [SecretSync.Render]: AppConnection.Render,
  [SecretSync.Flyio]: AppConnection.Flyio,
  [SecretSync.GitLab]: AppConnection.GitLab,
  [SecretSync.CloudflarePages]: AppConnection.Cloudflare,
  [SecretSync.CloudflareWorkers]: AppConnection.Cloudflare,
  [SecretSync.CloudflareSecretsStore]: AppConnection.Cloudflare,
  [SecretSync.Convex]: AppConnection.Convex,
  [SecretSync.Supabase]: AppConnection.Supabase,
  [SecretSync.Rundeck]: AppConnection.Rundeck,
  [SecretSync.Portainer]: AppConnection.Portainer,
  [SecretSync.Zabbix]: AppConnection.Zabbix,
  [SecretSync.Railway]: AppConnection.Railway,
  [SecretSync.Checkly]: AppConnection.Checkly,
  [SecretSync.DigitalOceanAppPlatform]: AppConnection.DigitalOcean,
  [SecretSync.Netlify]: AppConnection.Netlify,
  [SecretSync.Northflank]: AppConnection.Northflank,
  [SecretSync.Bitbucket]: AppConnection.Bitbucket,
  [SecretSync.LaravelForge]: AppConnection.LaravelForge,
  [SecretSync.Chef]: AppConnection.Chef,
  [SecretSync.OctopusDeploy]: AppConnection.OctopusDeploy,
  [SecretSync.CircleCI]: AppConnection.CircleCI,
  [SecretSync.AzureEntraIdScim]: AppConnection.AzureEntraId,
  [SecretSync.ExternalInfisical]: AppConnection.ExternalInfisical,
  [SecretSync.OVH]: AppConnection.OVH,
  [SecretSync.Devin]: AppConnection.Devin,
  [SecretSync.Ona]: AppConnection.Ona,
  [SecretSync.TravisCI]: AppConnection.TravisCI,
  [SecretSync.Snowflake]: AppConnection.Snowflake,
  [SecretSync.TriggerDev]: AppConnection.TriggerDev,
  [SecretSync.HasuraCloud]: AppConnection.HasuraCloud,
  [SecretSync.Qovery]: AppConnection.Qovery,
  [SecretSync.Cloud66]: AppConnection.Cloud66,
  [SecretSync.Spacelift]: AppConnection.Spacelift,
  [SecretSync.Daytona]: AppConnection.Daytona,
  [SecretSync.Keeper]: AppConnection.Keeper,
  [SecretSync.Jenkins]: AppConnection.Jenkins,
  [SecretSync.Coolify]: AppConnection.Coolify,
  [SecretSync.Buildkite]: AppConnection.Buildkite
};

export const SECRET_SYNC_INITIAL_SYNC_BEHAVIOR_MAP: Record<
  SecretSyncInitialSyncBehavior,
  (destinationName: string) => { name: string; description: string }
> = {
  [SecretSyncInitialSyncBehavior.OverwriteDestination]: (destinationName: string) => ({
    name: "Overwrite Destination Secrets",
    description: `Infisical will overwrite any secrets located in the ${destinationName} destination, removing any secrets that are not present within Infisical.`
  }),
  [SecretSyncInitialSyncBehavior.ImportPrioritizeSource]: (destinationName: string) => ({
    name:
      destinationName === "Infisical"
        ? "Import Destination Secrets - Prioritize Source (This Instance) Values"
        : "Import Destination Secrets - Prioritize Infisical Values",
    description: `Infisical will import any secrets present in the ${destinationName} destination prior to syncing, prioritizing values from Infisical over ${destinationName} when keys conflict.`
  }),
  [SecretSyncInitialSyncBehavior.ImportPrioritizeDestination]: (destinationName: string) => ({
    name:
      destinationName === "Infisical"
        ? "Import Destination Secrets - Prioritize Destination (Remote Instance) Values"
        : `Import Destination Secrets - Prioritize ${destinationName} Values`,
    description: `Infisical will import any secrets present in the ${destinationName} destination prior to syncing, prioritizing values from ${destinationName} over Infisical when keys conflict.`
  })
};

export const SECRET_SYNC_IMPORT_BEHAVIOR_MAP: Record<
  SecretSyncImportBehavior,
  (destinationName: string) => { name: string; description: string }
> = {
  [SecretSyncImportBehavior.PrioritizeSource]: (destinationName: string) => ({
    name:
      destinationName === "Infisical"
        ? "Prioritize Source (This Instance) Values"
        : "Prioritize Infisical Values",
    description: `Infisical will import any secrets present in the ${destinationName} destination, prioritizing values from Infisical over ${destinationName} when keys conflict.`
  }),
  [SecretSyncImportBehavior.PrioritizeDestination]: (destinationName: string) => ({
    name:
      destinationName === "Infisical"
        ? "Prioritize Destination (Remote Instance) Values"
        : `Prioritize ${destinationName} Values`,
    description: `Infisical will import any secrets present in the ${destinationName} destination, prioritizing values from ${destinationName} over Infisical when keys conflict.`
  })
};

export const HUMANITEC_SYNC_SCOPES: Record<
  HumanitecSyncScope,
  { name: string; description: string }
> = {
  [HumanitecSyncScope.Application]: {
    name: "Application",
    description:
      "Infisical will sync secrets as application level shared values to the specified Humanitec application."
  },
  [HumanitecSyncScope.Environment]: {
    name: "Environment",
    description:
      "Infisical will sync secrets as environment level shared values to the specified Humanitec application environment."
  }
};

export const GITHUB_SYNC_SECRET_TYPES: Record<
  GitHubSyncSecretType,
  { name: string; description: string }
> = {
  [GitHubSyncSecretType.Actions]: {
    name: "Actions",
    description:
      "Secrets available to GitHub Actions workflows. Supports organization, repository, and repository environment scopes."
  },
  [GitHubSyncSecretType.Dependabot]: {
    name: "Dependabot",
    description:
      "Secrets available to Dependabot, such as private registry credentials. Supports organization and repository scopes."
  },
  [GitHubSyncSecretType.Codespaces]: {
    name: "Codespaces",
    description:
      "Secrets available in GitHub Codespaces. Supports organization and repository scopes. Not available on GitHub Enterprise Server."
  }
};

// Responses from before secretType existed omit it, and those syncs are Actions syncs
export const getGitHubSyncSecretTypeName = (secretType?: GitHubSyncSecretType) =>
  GITHUB_SYNC_SECRET_TYPES[secretType ?? GitHubSyncSecretType.Actions].name;

export const GCP_SYNC_SCOPES: Record<GcpSyncScope, { name: string; description: string }> = {
  [GcpSyncScope.Global]: {
    name: "Global",
    description: "Secrets will be synced globally; being available in all project regions."
  },
  [GcpSyncScope.Region]: {
    name: "Region",
    description: "Secrets will be synced to the specified region."
  }
};

export const RENDER_SYNC_SCOPES: Record<RenderSyncScope, { name: string; description: string }> = {
  [RenderSyncScope.Service]: {
    name: "Service",
    description: "Infisical will sync secrets to the specified Render service."
  },
  [RenderSyncScope.EnvironmentGroup]: {
    name: "EnvironmentGroup",
    description: "Infisical will sync secrets to the specified Render environment group."
  }
};

export const CLOUDFLARE_SECRETS_STORE_SCOPE_LABELS: Record<CloudflareSecretsStoreScope, string> = {
  [CloudflareSecretsStoreScope.Workers]: "Workers",
  [CloudflareSecretsStoreScope.AiGateway]: "AI Gateway",
  [CloudflareSecretsStoreScope.Containers]: "Containers"
};

export const CLOUDFLARE_PAGES_VARIABLE_TYPE_LABELS: Record<CloudflarePagesVariableType, string> = {
  [CloudflarePagesVariableType.Secret]: "Secret",
  [CloudflarePagesVariableType.Text]: "Text"
};

export const CLOUDFLARE_WORKERS_VARIABLE_TYPE_LABELS: Record<
  CloudflareWorkersVariableType,
  string
> = {
  [CloudflareWorkersVariableType.Secret]: "Secret",
  [CloudflareWorkersVariableType.Text]: "Text",
  [CloudflareWorkersVariableType.Json]: "JSON"
};

export const CLOUDFLARE_WORKERS_SYNC_SCOPE_LABELS: Record<CloudflareWorkersSyncScope, string> = {
  [CloudflareWorkersSyncScope.Runtime]: "Runtime",
  [CloudflareWorkersSyncScope.Build]: "Build"
};

export const JENKINS_SYNC_SCOPE_LABELS: Record<JenkinsSyncScope, string> = {
  [JenkinsSyncScope.Global]: "Global",
  [JenkinsSyncScope.Folder]: "Folder"
};

export const COOLIFY_RESOURCE_TYPE_LABELS: Record<CoolifyResourceType, string> = {
  [CoolifyResourceType.Application]: "Application",
  [CoolifyResourceType.Service]: "Service",
  [CoolifyResourceType.Database]: "Database"
};

export const COOLIFY_SYNC_SCOPE_LABELS: Record<CoolifySyncScope, string> = {
  [CoolifySyncScope.Production]: "Production",
  [CoolifySyncScope.Preview]: "Preview Deployments"
};
