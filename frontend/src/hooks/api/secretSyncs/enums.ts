export enum SecretSync {
  AWSParameterStore = "aws-parameter-store",
  AWSSecretsManager = "aws-secrets-manager",
  GitHub = "github",
  GCPSecretManager = "gcp-secret-manager",
  AzureKeyVault = "azure-key-vault",
  AzureAppConfiguration = "azure-app-configuration",
  AzureDevOps = "azure-devops",
  Databricks = "databricks",
  Humanitec = "humanitec",
  TerraformCloud = "terraform-cloud",
  Camunda = "camunda",
  Vercel = "vercel",
  Windmill = "windmill",
  HCVault = "hashicorp-vault",
  TeamCity = "teamcity",
  OCIVault = "oci-vault",
  OnePass = "1password",
  Heroku = "heroku",
  Render = "render",
  Flyio = "flyio",
  GitLab = "gitlab",
  CloudflarePages = "cloudflare-pages",
  CloudflareWorkers = "cloudflare-workers",
  CloudflareSecretsStore = "cloudflare-secrets-store",
  Convex = "convex",
  Supabase = "supabase",
  Zabbix = "zabbix",
  Railway = "railway",
  Checkly = "checkly",
  DigitalOceanAppPlatform = "digital-ocean-app-platform",
  Netlify = "netlify",
  Northflank = "northflank",
  Bitbucket = "bitbucket",
  LaravelForge = "laravel-forge",
  Chef = "chef",
  OctopusDeploy = "octopus-deploy",
  CircleCI = "circleci",
  AzureEntraIdScim = "azure-entra-id-scim",
  ExternalInfisical = "external-infisical",
  OVH = "ovh",
  Devin = "devin",
  Ona = "ona",
  TravisCI = "travis-ci",
  Snowflake = "snowflake",
  TriggerDev = "trigger-dev",
  Rundeck = "rundeck",
  Portainer = "portainer",
  HasuraCloud = "hasura-cloud",
  Qovery = "qovery",
  Cloud66 = "cloud-66",
  Spacelift = "spacelift",
  Daytona = "daytona",
  DenoDeploy = "deno-deploy",
  Keeper = "keeper-password-manager",
  Jenkins = "jenkins",
  Coolify = "coolify",
  Buildkite = "buildkite"
}

export enum SecretSyncStatus {
  Pending = "pending",
  Running = "running",
  Succeeded = "succeeded",
  Failed = "failed"
}

export enum SecretSyncInitialSyncBehavior {
  OverwriteDestination = "overwrite-destination",
  ImportPrioritizeSource = "import-prioritize-source",
  ImportPrioritizeDestination = "import-prioritize-destination"
}

export enum SecretSyncImportBehavior {
  PrioritizeSource = "prioritize-source",
  PrioritizeDestination = "prioritize-destination"
}
