// Code in this file mirrors AppConnectionProvider and APP_CONNECTION_NAME_MAP (app-connection-enums.ts, app-connection-maps.ts).
package models

// App identifies the external system a connection talks to.
type App string

const (
	AppGitHub                App = "github"
	AppGitHubRadar           App = "github-radar"
	AppGitHubIac             App = "github-iac"
	AppAWS                   App = "aws"
	AppDatabricks            App = "databricks"
	AppGCP                   App = "gcp"
	AppAzureKeyVault         App = "azure-key-vault"
	AppAzureAppConfiguration App = "azure-app-configuration"
	AppAzureClientSecrets    App = "azure-client-secrets"
	AppAzureDevOps           App = "azure-devops"
	AppAzureADCS             App = "azure-adcs"
	AppADCS                  App = "adcs"
	AppAzureDNS              App = "azure-dns"
	AppHumanitec             App = "humanitec"
	AppTerraformCloud        App = "terraform-cloud"
	AppVercel                App = "vercel"
	AppPostgres              App = "postgres"
	AppMsSql                 App = "mssql"
	AppMySql                 App = "mysql"
	AppCamunda               App = "camunda"
	AppWindmill              App = "windmill"
	AppAuth0                 App = "auth0"
	AppHCVault               App = "hashicorp-vault"
	AppLDAP                  App = "ldap"
	AppTeamCity              App = "teamcity"
	AppOCI                   App = "oci"
	AppOracleDB              App = "oracledb"
	AppOnePass               App = "1password"
	AppHeroku                App = "heroku"
	AppRender                App = "render"
	AppFlyio                 App = "flyio"
	AppTriggerDev            App = "trigger-dev"
	AppGitLab                App = "gitlab"
	AppCloudflare            App = "cloudflare"
	AppDNSMadeEasy           App = "dns-made-easy"
	AppUltraDNS              App = "ultradns"
	AppZabbix                App = "zabbix"
	AppRailway               App = "railway"
	AppBitbucket             App = "bitbucket"
	AppCheckly               App = "checkly"
	AppSupabase              App = "supabase"
	AppDigitalOcean          App = "digital-ocean"
	AppNetlify               App = "netlify"
	AppOkta                  App = "okta"
	AppRedis                 App = "redis"
	AppMongoDB               App = "mongodb"
	AppLaravelForge          App = "laravel-forge"
	AppChef                  App = "chef"
	AppNorthflank            App = "northflank"
	AppOctopusDeploy         App = "octopus-deploy"
	AppSSH                   App = "ssh"
	AppDbt                   App = "dbt"
	AppSMB                   App = "smb"
	AppWinRM                 App = "winrm"
	AppOpenRouter            App = "open-router"
	AppOpenAI                App = "openai"
	AppCircleCI              App = "circleci"
	AppAzureEntraId          App = "azure-entra-id"
	AppVenafi                App = "venafi"
	AppVenafiTpp             App = "venafi-tpp"
	AppExternalInfisical     App = "external-infisical"
	AppDoppler               App = "doppler"
	AppNetScaler             App = "netscaler"
	AppPaloAltoNetworks      App = "palo-alto-networks"
	AppAnthropic             App = "anthropic"
	AppOVH                   App = "ovh"
	AppDevin                 App = "devin"
	AppOna                   App = "ona"
	AppDigiCert              App = "digicert"
	AppTravisCI              App = "travis-ci"
	AppSalesforce            App = "salesforce"
	AppSnowflake             App = "snowflake"
	AppDatadog               App = "datadog"
	AppF5BigIp               App = "f5-big-ip"
	AppGoDaddy               App = "godaddy"
	AppZeroSSL               App = "zerossl"
	AppConvex                App = "convex"
	AppRundeck               App = "rundeck"
	AppPortainer             App = "portainer"
	AppHasuraCloud           App = "hasura-cloud"
	AppQovery                App = "qovery"
	AppCloud66               App = "cloud-66"
	AppLiteLLM               App = "litellm"
	AppFireworks             App = "fireworks"
	AppKempLoadMaster        App = "kemp-loadmaster"
	AppImperva               App = "imperva"
	AppMicrosoftIntune       App = "microsoft-intune"
	AppNutanixPrismCentral   App = "nutanix-prism-central"
	AppPowerDns              App = "powerdns"
	AppSpacelift             App = "spacelift"
	AppDaytona               App = "daytona"
	AppStripe                App = "stripe"
	AppKeeper                App = "keeper"
	AppRedfish               App = "redfish"
	AppServiceNow            App = "servicenow"
	AppS3Compatible          App = "s3-compatible"
	AppAzureBlobStorage      App = "azure-blob-storage"
	AppJira                  App = "jira"
	AppClickHouse            App = "clickhouse"
	AppIncidentIo            App = "incident-io"
	AppSentinelOne           App = "sentinelone"
	AppLinear                App = "linear"
	AppJenkins               App = "jenkins"
	AppCoolify               App = "coolify"
	AppBuildkite             App = "buildkite"
	AppRfc2136               App = "rfc2136"
	AppKubernetes            App = "kubernetes"
)

var appNames = map[App]string{
	AppGitHub:                "GitHub",
	AppGitHubRadar:           "GitHub Radar",
	AppGitHubIac:             "GitHub IaC",
	AppAWS:                   "AWS",
	AppDatabricks:            "Databricks",
	AppGCP:                   "GCP",
	AppAzureKeyVault:         "Azure Key Vault",
	AppAzureAppConfiguration: "Azure App Configuration",
	AppAzureClientSecrets:    "Azure Client Secrets",
	AppAzureDevOps:           "Azure DevOps",
	AppAzureADCS:             "Azure ADCS (Web Enrollment)",
	AppADCS:                  "Microsoft ADCS",
	AppAzureDNS:              "Azure DNS",
	AppHumanitec:             "Humanitec",
	AppTerraformCloud:        "Terraform Cloud",
	AppVercel:                "Vercel",
	AppPostgres:              "PostgreSQL",
	AppMsSql:                 "Microsoft SQL Server",
	AppMySql:                 "MySQL",
	AppCamunda:               "Camunda",
	AppWindmill:              "Windmill",
	AppAuth0:                 "Auth0",
	AppHCVault:               "Hashicorp Vault",
	AppLDAP:                  "LDAP",
	AppTeamCity:              "TeamCity",
	AppOCI:                   "OCI",
	AppOracleDB:              "OracleDB",
	AppOnePass:               "1Password",
	AppHeroku:                "Heroku",
	AppRender:                "Render",
	AppFlyio:                 "Fly.io",
	AppTriggerDev:            "Trigger.dev",
	AppGitLab:                "GitLab",
	AppCloudflare:            "Cloudflare",
	AppDNSMadeEasy:           "DNS Made Easy",
	AppUltraDNS:              "UltraDNS",
	AppZabbix:                "Zabbix",
	AppRailway:               "Railway",
	AppBitbucket:             "Bitbucket",
	AppCheckly:               "Checkly",
	AppSupabase:              "Supabase",
	AppDigitalOcean:          "DigitalOcean App Platform",
	AppNetlify:               "Netlify",
	AppOkta:                  "Okta",
	AppRedis:                 "Redis",
	AppMongoDB:               "MongoDB",
	AppLaravelForge:          "Laravel Forge",
	AppChef:                  "Chef",
	AppNorthflank:            "Northflank",
	AppOctopusDeploy:         "Octopus Deploy",
	AppSSH:                   "SSH",
	AppDbt:                   "DBT",
	AppSMB:                   "Windows (SMB)",
	AppWinRM:                 "Windows (WinRM)",
	AppOpenRouter:            "OpenRouter",
	AppOpenAI:                "OpenAI",
	AppCircleCI:              "CircleCI",
	AppAzureEntraId:          "Azure Entra ID",
	AppVenafi:                "Venafi TLS Protect Cloud",
	AppVenafiTpp:             "Venafi TPP",
	AppExternalInfisical:     "Infisical",
	AppDoppler:               "Doppler",
	AppNetScaler:             "NetScaler",
	AppPaloAltoNetworks:      "Palo Alto Networks",
	AppAnthropic:             "Anthropic",
	AppOVH:                   "OVHcloud",
	AppDevin:                 "Devin",
	AppOna:                   "Ona",
	AppDigiCert:              "DigiCert",
	AppTravisCI:              "Travis CI",
	AppSalesforce:            "Salesforce",
	AppSnowflake:             "Snowflake",
	AppDatadog:               "Datadog",
	AppF5BigIp:               "F5 BIG-IP",
	AppGoDaddy:               "GoDaddy",
	AppZeroSSL:               "ZeroSSL",
	AppConvex:                "Convex",
	AppRundeck:               "Rundeck",
	AppPortainer:             "Portainer",
	AppHasuraCloud:           "Hasura Cloud",
	AppQovery:                "Qovery",
	AppCloud66:               "Cloud 66",
	AppLiteLLM:               "LiteLLM",
	AppFireworks:             "Fireworks",
	AppKempLoadMaster:        "Kemp LoadMaster",
	AppImperva:               "Imperva",
	AppMicrosoftIntune:       "Microsoft Intune",
	AppNutanixPrismCentral:   "Nutanix Prism Central",
	AppPowerDns:              "PowerDNS",
	AppSpacelift:             "Spacelift",
	AppDaytona:               "Daytona",
	AppStripe:                "Stripe",
	AppKeeper:                "Keeper",
	AppRedfish:               "Redfish",
	AppServiceNow:            "ServiceNow",
	AppS3Compatible:          "S3-Compatible Storage",
	AppAzureBlobStorage:      "Azure Blob Storage",
	AppJira:                  "Jira",
	AppClickHouse:            "ClickHouse",
	AppIncidentIo:            "incident.io",
	AppSentinelOne:           "SentinelOne",
	AppLinear:                "Linear",
	AppJenkins:               "Jenkins",
	AppCoolify:               "Coolify",
	AppBuildkite:             "Buildkite",
	AppRfc2136:               "DNS Server (RFC 2136)",
	AppKubernetes:            "Kubernetes",
}

// Name is the provider's display name, used in messages the API returns.
func (a App) Name() string {
	if name, ok := appNames[a]; ok {
		return name
	}
	return string(a)
}

// RequiresEnterprisePlan reports whether using the provider needs the enterprise app connections plan feature.
func (a App) RequiresEnterprisePlan() bool {
	switch a {
	case AppOCI, AppOracleDB, AppChef, AppMicrosoftIntune, AppServiceNow:
		return true
	default:
		return false
	}
}
