export enum AppConnectionProvider {
  GitHub = "github",
  GitHubRadar = "github-radar",
  GitHubIac = "github-iac",
  AWS = "aws",
  Databricks = "databricks",
  GCP = "gcp",
  AzureKeyVault = "azure-key-vault",
  AzureAppConfiguration = "azure-app-configuration",
  AzureClientSecrets = "azure-client-secrets",
  AzureDevOps = "azure-devops",
  AzureADCS = "azure-adcs",
  ADCS = "adcs",
  AzureDNS = "azure-dns",
  Humanitec = "humanitec",
  TerraformCloud = "terraform-cloud",
  Vercel = "vercel",
  Postgres = "postgres",
  MsSql = "mssql",
  MySql = "mysql",
  Camunda = "camunda",
  Windmill = "windmill",
  Auth0 = "auth0",
  HCVault = "hashicorp-vault",
  LDAP = "ldap",
  TeamCity = "teamcity",
  OCI = "oci",
  OracleDB = "oracledb",
  OnePass = "1password",
  Heroku = "heroku",
  Render = "render",
  Flyio = "flyio",
  TriggerDev = "trigger-dev",
  GitLab = "gitlab",
  Cloudflare = "cloudflare",
  DNSMadeEasy = "dns-made-easy",
  UltraDNS = "ultradns",
  Zabbix = "zabbix",
  Railway = "railway",
  Bitbucket = "bitbucket",
  Checkly = "checkly",
  Supabase = "supabase",
  DigitalOcean = "digital-ocean",
  Netlify = "netlify",
  Okta = "okta",
  Redis = "redis",
  MongoDB = "mongodb",
  LaravelForge = "laravel-forge",
  Chef = "chef",
  Northflank = "northflank",
  OctopusDeploy = "octopus-deploy",
  SSH = "ssh",
  Dbt = "dbt",
  SMB = "smb",
  WinRM = "winrm",
  OpenRouter = "open-router",
  OpenAI = "openai",
  CircleCI = "circleci",
  AzureEntraId = "azure-entra-id",
  Venafi = "venafi",
  VenafiTpp = "venafi-tpp",
  ExternalInfisical = "external-infisical",
  Doppler = "doppler",
  NetScaler = "netscaler",
  PaloAltoNetworks = "palo-alto-networks",
  Anthropic = "anthropic",
  OVH = "ovh",
  Devin = "devin",
  Ona = "ona",
  DigiCert = "digicert",
  TravisCI = "travis-ci",
  Salesforce = "salesforce",
  Snowflake = "snowflake",
  Datadog = "datadog",
  F5BigIp = "f5-big-ip",
  GoDaddy = "godaddy",
  ZeroSSL = "zerossl",
  Convex = "convex",
  Rundeck = "rundeck",
  Portainer = "portainer",
  HasuraCloud = "hasura-cloud",
  Qovery = "qovery",
  Cloud66 = "cloud-66",
  LiteLLM = "litellm",
  Fireworks = "fireworks",
  KempLoadMaster = "kemp-loadmaster",
  Imperva = "imperva",
  MicrosoftIntune = "microsoft-intune",
  NutanixPrismCentral = "nutanix-prism-central",
  PowerDns = "powerdns",
  Spacelift = "spacelift",
  Daytona = "daytona",
  Stripe = "stripe",
  Keeper = "keeper",
  Redfish = "redfish",
  ServiceNow = "servicenow",
  S3Compatible = "s3-compatible",
  AzureBlobStorage = "azure-blob-storage",
  Jira = "jira",
  ClickHouse = "clickhouse",
  IncidentIo = "incident-io",
  SentinelOne = "sentinelone",
  Linear = "linear",
  Jenkins = "jenkins",
  Coolify = "coolify",
  Buildkite = "buildkite",
  Rfc2136 = "rfc2136",
  Kubernetes = "kubernetes"
}

export enum AWSRegion {
  // US
  US_EAST_1 = "us-east-1", // N. Virginia
  US_EAST_2 = "us-east-2", // Ohio
  US_WEST_1 = "us-west-1", // N. California
  US_WEST_2 = "us-west-2", // Oregon

  // GovCloud
  US_GOV_EAST_1 = "us-gov-east-1", // US-East
  US_GOV_WEST_1 = "us-gov-west-1", // US-West

  // Africa
  AF_SOUTH_1 = "af-south-1", // Cape Town

  // Asia Pacific
  AP_EAST_1 = "ap-east-1", // Hong Kong
  AP_EAST_2 = "ap-east-2", // Taipei
  AP_SOUTH_1 = "ap-south-1", // Mumbai
  AP_SOUTH_2 = "ap-south-2", // Hyderabad
  AP_NORTHEAST_1 = "ap-northeast-1", // Tokyo
  AP_NORTHEAST_2 = "ap-northeast-2", // Seoul
  AP_NORTHEAST_3 = "ap-northeast-3", // Osaka
  AP_SOUTHEAST_1 = "ap-southeast-1", // Singapore
  AP_SOUTHEAST_2 = "ap-southeast-2", // Sydney
  AP_SOUTHEAST_3 = "ap-southeast-3", // Jakarta
  AP_SOUTHEAST_4 = "ap-southeast-4", // Melbourne
  AP_SOUTHEAST_5 = "ap-southeast-5", // Malaysia
  AP_SOUTHEAST_6 = "ap-southeast-6", // New Zealand
  AP_SOUTHEAST_7 = "ap-southeast-7", // Thailand

  // Canada
  CA_CENTRAL_1 = "ca-central-1", // Central
  CA_WEST_1 = "ca-west-1", // Calgary

  // Mexico
  MX_CENTRAL_1 = "mx-central-1", // Central

  // Europe
  EU_CENTRAL_1 = "eu-central-1", // Frankfurt
  EU_CENTRAL_2 = "eu-central-2", // Zurich
  EU_WEST_1 = "eu-west-1", // Ireland
  EU_WEST_2 = "eu-west-2", // London
  EU_WEST_3 = "eu-west-3", // Paris
  EU_SOUTH_1 = "eu-south-1", // Milan
  EU_SOUTH_2 = "eu-south-2", // Spain
  EU_NORTH_1 = "eu-north-1", // Stockholm

  // Middle East
  IL_CENTRAL_1 = "il-central-1", // Tel Aviv
  ME_SOUTH_1 = "me-south-1", // Bahrain
  ME_CENTRAL_1 = "me-central-1", // UAE

  // South America
  SA_EAST_1 = "sa-east-1", // Sao Paulo
  SA_WEST_1 = "sa-west-1" // Chile
}

export enum AppConnectionPlanType {
  Enterprise = "enterprise",
  Regular = "regular"
}
