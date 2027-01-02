// Code generated from backend/src/domains/platform/app-connections/ce/models/app-connection-{enums,maps}.ts; DO NOT EDIT.

package models

// Provider is the external service a connection stores credentials for (AppConnectionProvider).
type Provider string

const (
	ProviderGitHub                Provider = "github"
	ProviderGitHubRadar           Provider = "github-radar"
	ProviderGitHubIac             Provider = "github-iac"
	ProviderAWS                   Provider = "aws"
	ProviderDatabricks            Provider = "databricks"
	ProviderGCP                   Provider = "gcp"
	ProviderAzureKeyVault         Provider = "azure-key-vault"
	ProviderAzureAppConfiguration Provider = "azure-app-configuration"
	ProviderAzureClientSecrets    Provider = "azure-client-secrets"
	ProviderAzureDevOps           Provider = "azure-devops"
	ProviderAzureADCS             Provider = "azure-adcs"
	ProviderADCS                  Provider = "adcs"
	ProviderAzureDNS              Provider = "azure-dns"
	ProviderHumanitec             Provider = "humanitec"
	ProviderTerraformCloud        Provider = "terraform-cloud"
	ProviderVercel                Provider = "vercel"
	ProviderPostgres              Provider = "postgres"
	ProviderMsSql                 Provider = "mssql"
	ProviderMySql                 Provider = "mysql"
	ProviderCamunda               Provider = "camunda"
	ProviderWindmill              Provider = "windmill"
	ProviderAuth0                 Provider = "auth0"
	ProviderHCVault               Provider = "hashicorp-vault"
	ProviderLDAP                  Provider = "ldap"
	ProviderTeamCity              Provider = "teamcity"
	ProviderOCI                   Provider = "oci"
	ProviderOracleDB              Provider = "oracledb"
	ProviderOnePass               Provider = "1password"
	ProviderHeroku                Provider = "heroku"
	ProviderRender                Provider = "render"
	ProviderFlyio                 Provider = "flyio"
	ProviderTriggerDev            Provider = "trigger-dev"
	ProviderGitLab                Provider = "gitlab"
	ProviderCloudflare            Provider = "cloudflare"
	ProviderDNSMadeEasy           Provider = "dns-made-easy"
	ProviderUltraDNS              Provider = "ultradns"
	ProviderZabbix                Provider = "zabbix"
	ProviderRailway               Provider = "railway"
	ProviderBitbucket             Provider = "bitbucket"
	ProviderCheckly               Provider = "checkly"
	ProviderSupabase              Provider = "supabase"
	ProviderDigitalOcean          Provider = "digital-ocean"
	ProviderNetlify               Provider = "netlify"
	ProviderOkta                  Provider = "okta"
	ProviderRedis                 Provider = "redis"
	ProviderMongoDB               Provider = "mongodb"
	ProviderLaravelForge          Provider = "laravel-forge"
	ProviderChef                  Provider = "chef"
	ProviderNorthflank            Provider = "northflank"
	ProviderOctopusDeploy         Provider = "octopus-deploy"
	ProviderSSH                   Provider = "ssh"
	ProviderDbt                   Provider = "dbt"
	ProviderSMB                   Provider = "smb"
	ProviderWinRM                 Provider = "winrm"
	ProviderOpenRouter            Provider = "open-router"
	ProviderOpenAI                Provider = "openai"
	ProviderCircleCI              Provider = "circleci"
	ProviderAzureEntraId          Provider = "azure-entra-id"
	ProviderVenafi                Provider = "venafi"
	ProviderVenafiTpp             Provider = "venafi-tpp"
	ProviderExternalInfisical     Provider = "external-infisical"
	ProviderDoppler               Provider = "doppler"
	ProviderNetScaler             Provider = "netscaler"
	ProviderPaloAltoNetworks      Provider = "palo-alto-networks"
	ProviderAnthropic             Provider = "anthropic"
	ProviderOVH                   Provider = "ovh"
	ProviderDevin                 Provider = "devin"
	ProviderOna                   Provider = "ona"
	ProviderDigiCert              Provider = "digicert"
	ProviderTravisCI              Provider = "travis-ci"
	ProviderSalesforce            Provider = "salesforce"
	ProviderSnowflake             Provider = "snowflake"
	ProviderDatadog               Provider = "datadog"
	ProviderF5BigIp               Provider = "f5-big-ip"
	ProviderGoDaddy               Provider = "godaddy"
	ProviderZeroSSL               Provider = "zerossl"
	ProviderConvex                Provider = "convex"
	ProviderRundeck               Provider = "rundeck"
	ProviderPortainer             Provider = "portainer"
	ProviderHasuraCloud           Provider = "hasura-cloud"
	ProviderQovery                Provider = "qovery"
	ProviderCloud66               Provider = "cloud-66"
	ProviderLiteLLM               Provider = "litellm"
	ProviderFireworks             Provider = "fireworks"
	ProviderKempLoadMaster        Provider = "kemp-loadmaster"
	ProviderImperva               Provider = "imperva"
	ProviderMicrosoftIntune       Provider = "microsoft-intune"
	ProviderNutanixPrismCentral   Provider = "nutanix-prism-central"
	ProviderPowerDns              Provider = "powerdns"
	ProviderSpacelift             Provider = "spacelift"
	ProviderDaytona               Provider = "daytona"
	ProviderStripe                Provider = "stripe"
	ProviderKeeper                Provider = "keeper"
	ProviderRedfish               Provider = "redfish"
	ProviderServiceNow            Provider = "servicenow"
	ProviderS3Compatible          Provider = "s3-compatible"
	ProviderAzureBlobStorage      Provider = "azure-blob-storage"
	ProviderJira                  Provider = "jira"
	ProviderClickHouse            Provider = "clickhouse"
	ProviderIncidentIo            Provider = "incident-io"
	ProviderSentinelOne           Provider = "sentinelone"
	ProviderLinear                Provider = "linear"
	ProviderJenkins               Provider = "jenkins"
	ProviderCoolify               Provider = "coolify"
	ProviderBuildkite             Provider = "buildkite"
	ProviderRfc2136               Provider = "rfc2136"
	ProviderKubernetes            Provider = "kubernetes"
)

var providerNames = map[Provider]string{
	ProviderGitHub:                "GitHub",
	ProviderGitHubRadar:           "GitHub Radar",
	ProviderGitHubIac:             "GitHub IaC",
	ProviderAWS:                   "AWS",
	ProviderDatabricks:            "Databricks",
	ProviderGCP:                   "GCP",
	ProviderAzureKeyVault:         "Azure Key Vault",
	ProviderAzureAppConfiguration: "Azure App Configuration",
	ProviderAzureClientSecrets:    "Azure Client Secrets",
	ProviderAzureDevOps:           "Azure DevOps",
	ProviderAzureADCS:             "Azure ADCS (Web Enrollment)",
	ProviderADCS:                  "Microsoft ADCS",
	ProviderAzureDNS:              "Azure DNS",
	ProviderHumanitec:             "Humanitec",
	ProviderTerraformCloud:        "Terraform Cloud",
	ProviderVercel:                "Vercel",
	ProviderPostgres:              "PostgreSQL",
	ProviderMsSql:                 "Microsoft SQL Server",
	ProviderMySql:                 "MySQL",
	ProviderCamunda:               "Camunda",
	ProviderWindmill:              "Windmill",
	ProviderAuth0:                 "Auth0",
	ProviderHCVault:               "Hashicorp Vault",
	ProviderLDAP:                  "LDAP",
	ProviderTeamCity:              "TeamCity",
	ProviderOCI:                   "OCI",
	ProviderOracleDB:              "OracleDB",
	ProviderOnePass:               "1Password",
	ProviderHeroku:                "Heroku",
	ProviderRender:                "Render",
	ProviderFlyio:                 "Fly.io",
	ProviderTriggerDev:            "Trigger.dev",
	ProviderGitLab:                "GitLab",
	ProviderCloudflare:            "Cloudflare",
	ProviderDNSMadeEasy:           "DNS Made Easy",
	ProviderUltraDNS:              "UltraDNS",
	ProviderZabbix:                "Zabbix",
	ProviderRailway:               "Railway",
	ProviderBitbucket:             "Bitbucket",
	ProviderCheckly:               "Checkly",
	ProviderSupabase:              "Supabase",
	ProviderDigitalOcean:          "DigitalOcean App Platform",
	ProviderNetlify:               "Netlify",
	ProviderOkta:                  "Okta",
	ProviderRedis:                 "Redis",
	ProviderMongoDB:               "MongoDB",
	ProviderLaravelForge:          "Laravel Forge",
	ProviderChef:                  "Chef",
	ProviderNorthflank:            "Northflank",
	ProviderOctopusDeploy:         "Octopus Deploy",
	ProviderSSH:                   "SSH",
	ProviderDbt:                   "DBT",
	ProviderSMB:                   "Windows (SMB)",
	ProviderWinRM:                 "Windows (WinRM)",
	ProviderOpenRouter:            "OpenRouter",
	ProviderOpenAI:                "OpenAI",
	ProviderCircleCI:              "CircleCI",
	ProviderAzureEntraId:          "Azure Entra ID",
	ProviderVenafi:                "Venafi TLS Protect Cloud",
	ProviderVenafiTpp:             "Venafi TPP",
	ProviderExternalInfisical:     "Infisical",
	ProviderDoppler:               "Doppler",
	ProviderNetScaler:             "NetScaler",
	ProviderPaloAltoNetworks:      "Palo Alto Networks",
	ProviderAnthropic:             "Anthropic",
	ProviderOVH:                   "OVHcloud",
	ProviderDevin:                 "Devin",
	ProviderOna:                   "Ona",
	ProviderDigiCert:              "DigiCert",
	ProviderTravisCI:              "Travis CI",
	ProviderSalesforce:            "Salesforce",
	ProviderSnowflake:             "Snowflake",
	ProviderDatadog:               "Datadog",
	ProviderF5BigIp:               "F5 BIG-IP",
	ProviderGoDaddy:               "GoDaddy",
	ProviderZeroSSL:               "ZeroSSL",
	ProviderConvex:                "Convex",
	ProviderRundeck:               "Rundeck",
	ProviderPortainer:             "Portainer",
	ProviderHasuraCloud:           "Hasura Cloud",
	ProviderQovery:                "Qovery",
	ProviderCloud66:               "Cloud 66",
	ProviderLiteLLM:               "LiteLLM",
	ProviderFireworks:             "Fireworks",
	ProviderKempLoadMaster:        "Kemp LoadMaster",
	ProviderImperva:               "Imperva",
	ProviderMicrosoftIntune:       "Microsoft Intune",
	ProviderNutanixPrismCentral:   "Nutanix Prism Central",
	ProviderPowerDns:              "PowerDNS",
	ProviderSpacelift:             "Spacelift",
	ProviderDaytona:               "Daytona",
	ProviderStripe:                "Stripe",
	ProviderKeeper:                "Keeper",
	ProviderRedfish:               "Redfish",
	ProviderServiceNow:            "ServiceNow",
	ProviderS3Compatible:          "S3-Compatible Storage",
	ProviderAzureBlobStorage:      "Azure Blob Storage",
	ProviderJira:                  "Jira",
	ProviderClickHouse:            "ClickHouse",
	ProviderIncidentIo:            "incident.io",
	ProviderSentinelOne:           "SentinelOne",
	ProviderLinear:                "Linear",
	ProviderJenkins:               "Jenkins",
	ProviderCoolify:               "Coolify",
	ProviderBuildkite:             "Buildkite",
	ProviderRfc2136:               "DNS Server (RFC 2136)",
	ProviderKubernetes:            "Kubernetes",
}

var enterpriseProviders = map[Provider]bool{
	ProviderOCI:             true,
	ProviderOracleDB:        true,
	ProviderChef:            true,
	ProviderMicrosoftIntune: true,
	ProviderServiceNow:      true,
}
