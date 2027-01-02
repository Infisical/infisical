package provider

// Slug is the stored destination value of a sync.
type Slug string

const (
	AWSParameterStore       Slug = "aws-parameter-store"
	AWSSecretsManager       Slug = "aws-secrets-manager"
	GitHub                  Slug = "github"
	GCPSecretManager        Slug = "gcp-secret-manager"
	AzureKeyVault           Slug = "azure-key-vault"
	AzureAppConfiguration   Slug = "azure-app-configuration"
	AzureDevOps             Slug = "azure-devops"
	Databricks              Slug = "databricks"
	Humanitec               Slug = "humanitec"
	TerraformCloud          Slug = "terraform-cloud"
	Camunda                 Slug = "camunda"
	Vercel                  Slug = "vercel"
	Windmill                Slug = "windmill"
	HCVault                 Slug = "hashicorp-vault"
	TeamCity                Slug = "teamcity"
	OCIVault                Slug = "oci-vault"
	OnePass                 Slug = "1password"
	Heroku                  Slug = "heroku"
	Render                  Slug = "render"
	Flyio                   Slug = "flyio"
	TriggerDev              Slug = "trigger-dev"
	GitLab                  Slug = "gitlab"
	CloudflarePages         Slug = "cloudflare-pages"
	CloudflareWorkers       Slug = "cloudflare-workers"
	CloudflareSecretsStore  Slug = "cloudflare-secrets-store"
	Convex                  Slug = "convex"
	Supabase                Slug = "supabase"
	Zabbix                  Slug = "zabbix"
	Railway                 Slug = "railway"
	Checkly                 Slug = "checkly"
	DigitalOceanAppPlatform Slug = "digital-ocean-app-platform"
	Netlify                 Slug = "netlify"
	Northflank              Slug = "northflank"
	Bitbucket               Slug = "bitbucket"
	LaravelForge            Slug = "laravel-forge"
	Chef                    Slug = "chef"
	OctopusDeploy           Slug = "octopus-deploy"
	CircleCI                Slug = "circleci"
	AzureEntraIdScim        Slug = "azure-entra-id-scim"
	ExternalInfisical       Slug = "external-infisical"
	OVH                     Slug = "ovh"
	Devin                   Slug = "devin"
	Ona                     Slug = "ona"
	TravisCI                Slug = "travis-ci"
	Snowflake               Slug = "snowflake"
	Rundeck                 Slug = "rundeck"
	Portainer               Slug = "portainer"
	HasuraCloud             Slug = "hasura-cloud"
	Qovery                  Slug = "qovery"
	Cloud66                 Slug = "cloud-66"
	Spacelift               Slug = "spacelift"
	Daytona                 Slug = "daytona"
	Keeper                  Slug = "keeper-password-manager"
	Jenkins                 Slug = "jenkins"
	Coolify                 Slug = "coolify"
	Buildkite               Slug = "buildkite"
)

var slugNames = map[Slug]string{
	AWSParameterStore:       "AWS Parameter Store",
	AWSSecretsManager:       "AWS Secrets Manager",
	GitHub:                  "GitHub",
	GCPSecretManager:        "GCP Secret Manager",
	AzureKeyVault:           "Azure Key Vault",
	AzureAppConfiguration:   "Azure App Configuration",
	AzureDevOps:             "Azure DevOps",
	Databricks:              "Databricks",
	Humanitec:               "Humanitec",
	TerraformCloud:          "Terraform Cloud",
	Camunda:                 "Camunda",
	Vercel:                  "Vercel",
	Windmill:                "Windmill",
	HCVault:                 "Hashicorp Vault",
	TeamCity:                "TeamCity",
	OCIVault:                "OCI Vault",
	OnePass:                 "1Password",
	Heroku:                  "Heroku",
	Render:                  "Render",
	Flyio:                   "Fly.io",
	TriggerDev:              "Trigger.dev",
	GitLab:                  "GitLab",
	CloudflarePages:         "Cloudflare Pages",
	CloudflareWorkers:       "Cloudflare Workers",
	CloudflareSecretsStore:  "Cloudflare Secrets Store",
	Convex:                  "Convex",
	Supabase:                "Supabase",
	Zabbix:                  "Zabbix",
	Railway:                 "Railway",
	Checkly:                 "Checkly",
	DigitalOceanAppPlatform: "Digital Ocean App Platform",
	Netlify:                 "Netlify",
	Northflank:              "Northflank",
	Bitbucket:               "Bitbucket",
	LaravelForge:            "Laravel Forge",
	Chef:                    "Chef",
	OctopusDeploy:           "Octopus Deploy",
	CircleCI:                "CircleCI",
	AzureEntraIdScim:        "Azure Entra ID SCIM",
	ExternalInfisical:       "Infisical",
	OVH:                     "OVHcloud",
	Devin:                   "Devin",
	Ona:                     "Ona",
	TravisCI:                "Travis CI",
	Snowflake:               "Snowflake",
	Rundeck:                 "Rundeck",
	Portainer:               "Portainer",
	HasuraCloud:             "Hasura Cloud",
	Qovery:                  "Qovery",
	Cloud66:                 "Cloud 66",
	Spacelift:               "Spacelift",
	Daytona:                 "Daytona",
	Keeper:                  "Keeper Password Manager",
	Jenkins:                 "Jenkins",
	Coolify:                 "Coolify",
	Buildkite:               "Buildkite",
}

// IsKnown reports whether the value is a destination the TS enum declares.
func (s Slug) IsKnown() bool { _, ok := slugNames[s]; return ok }

// Name is the display name (SECRET_SYNC_NAME_MAP).
func (s Slug) Name() string { return slugNames[s] }
