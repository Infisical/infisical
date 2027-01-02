package models

import (
	"slices"
	"strings"
)

// Destination is where a sync writes secrets (the TS SecretSync enum).
type Destination string

const (
	DestinationOnePassword             Destination = "1password"
	DestinationAWSParameterStore       Destination = "aws-parameter-store"
	DestinationAWSSecretsManager       Destination = "aws-secrets-manager"
	DestinationAzureAppConfiguration   Destination = "azure-app-configuration"
	DestinationAzureDevOps             Destination = "azure-devops"
	DestinationAzureEntraIdScim        Destination = "azure-entra-id-scim"
	DestinationAzureKeyVault           Destination = "azure-key-vault"
	DestinationBitbucket               Destination = "bitbucket"
	DestinationBuildkite               Destination = "buildkite"
	DestinationCamunda                 Destination = "camunda"
	DestinationCheckly                 Destination = "checkly"
	DestinationChef                    Destination = "chef"
	DestinationCircleCI                Destination = "circleci"
	DestinationCloud66                 Destination = "cloud-66"
	DestinationCloudflarePages         Destination = "cloudflare-pages"
	DestinationCloudflareSecretsStore  Destination = "cloudflare-secrets-store"
	DestinationCloudflareWorkers       Destination = "cloudflare-workers"
	DestinationConvex                  Destination = "convex"
	DestinationCoolify                 Destination = "coolify"
	DestinationDatabricks              Destination = "databricks"
	DestinationDaytona                 Destination = "daytona"
	DestinationDevin                   Destination = "devin"
	DestinationDigitalOceanAppPlatform Destination = "digital-ocean-app-platform"
	DestinationExternalInfisical       Destination = "external-infisical"
	DestinationFlyio                   Destination = "flyio"
	DestinationGCPSecretManager        Destination = "gcp-secret-manager"
	DestinationGitHub                  Destination = "github"
	DestinationGitLab                  Destination = "gitlab"
	DestinationHCVault                 Destination = "hashicorp-vault"
	DestinationHasuraCloud             Destination = "hasura-cloud"
	DestinationHeroku                  Destination = "heroku"
	DestinationHumanitec               Destination = "humanitec"
	DestinationJenkins                 Destination = "jenkins"
	DestinationKeeper                  Destination = "keeper-password-manager"
	DestinationLaravelForge            Destination = "laravel-forge"
	DestinationNetlify                 Destination = "netlify"
	DestinationNorthflank              Destination = "northflank"
	DestinationOCIVault                Destination = "oci-vault"
	DestinationOctopusDeploy           Destination = "octopus-deploy"
	DestinationOna                     Destination = "ona"
	DestinationOVH                     Destination = "ovh"
	DestinationPortainer               Destination = "portainer"
	DestinationQovery                  Destination = "qovery"
	DestinationRailway                 Destination = "railway"
	DestinationRender                  Destination = "render"
	DestinationRundeck                 Destination = "rundeck"
	DestinationSnowflake               Destination = "snowflake"
	DestinationSpacelift               Destination = "spacelift"
	DestinationSupabase                Destination = "supabase"
	DestinationTeamCity                Destination = "teamcity"
	DestinationTerraformCloud          Destination = "terraform-cloud"
	DestinationTravisCI                Destination = "travis-ci"
	DestinationTriggerDev              Destination = "trigger-dev"
	DestinationVercel                  Destination = "vercel"
	DestinationWindmill                Destination = "windmill"
	DestinationZabbix                  Destination = "zabbix"
)

// DestinationInfo is what the API reports about a destination and what the sync rules need to
// know about it. ListFlags mirror the TS *_SYNC_LIST_OPTION constants.
type DestinationInfo struct {
	Name string
	// Connection is the app connection provider a sync to this destination uses.
	Connection string
	// OperationName is the destination's part of the OpenAPI operation IDs (list<Name>SecretSyncs).
	OperationName                   string
	CanImportSecrets                bool
	CanRemoveSecretsOnDeletion      bool
	SupportsKeySchema               bool
	SupportsDisableSecretDeletion   bool
	SupportsPreserveFolderStructure bool
	Enterprise                      bool
	// Deferred destinations are out of scope for this version (port/SCOPE.md): their syncs can be
	// listed, read and deleted, but not created, changed or run.
	Deferred bool
}

var destinations = map[Destination]DestinationInfo{
	DestinationOnePassword:             {Name: "1Password", Connection: "1password", OperationName: "OnePassword", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationAWSParameterStore:       {Name: "AWS Parameter Store", Connection: "aws", OperationName: "AwsParameterStore", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, SupportsPreserveFolderStructure: true},
	DestinationAWSSecretsManager:       {Name: "AWS Secrets Manager", Connection: "aws", OperationName: "AwsSecretsManager", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, SupportsPreserveFolderStructure: true},
	DestinationAzureAppConfiguration:   {Name: "Azure App Configuration", Connection: "azure-app-configuration", OperationName: "AzureAppConfiguration", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationAzureDevOps:             {Name: "Azure DevOps", Connection: "azure-devops", OperationName: "AzureDevops", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationAzureEntraIdScim:        {Name: "Azure Entra ID SCIM", Connection: "azure-entra-id", OperationName: "AzureEntraIdScim", Deferred: true},
	DestinationAzureKeyVault:           {Name: "Azure Key Vault", Connection: "azure-key-vault", OperationName: "AzureKeyVault", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationBitbucket:               {Name: "Bitbucket", Connection: "bitbucket", OperationName: "Bitbucket", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationBuildkite:               {Name: "Buildkite", Connection: "buildkite", OperationName: "Buildkite", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationCamunda:                 {Name: "Camunda", Connection: "camunda", OperationName: "Camunda", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationCheckly:                 {Name: "Checkly", Connection: "checkly", OperationName: "Checkly", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationChef:                    {Name: "Chef", Connection: "chef", OperationName: "Chef", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Enterprise: true, Deferred: true},
	DestinationCircleCI:                {Name: "CircleCI", Connection: "circleci", OperationName: "Circleci", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationCloud66:                 {Name: "Cloud 66", Connection: "cloud-66", OperationName: "Cloud66", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationCloudflarePages:         {Name: "Cloudflare Pages", Connection: "cloudflare", OperationName: "CloudflarePages", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationCloudflareSecretsStore:  {Name: "Cloudflare Secrets Store", Connection: "cloudflare", OperationName: "CloudflareSecretsStore", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationCloudflareWorkers:       {Name: "Cloudflare Workers", Connection: "cloudflare", OperationName: "CloudflareWorkers", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationConvex:                  {Name: "Convex", Connection: "convex", OperationName: "Convex", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationCoolify:                 {Name: "Coolify", Connection: "coolify", OperationName: "Coolify", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationDatabricks:              {Name: "Databricks", Connection: "databricks", OperationName: "Databricks", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationDaytona:                 {Name: "Daytona", Connection: "daytona", OperationName: "Daytona", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationDevin:                   {Name: "Devin", Connection: "devin", OperationName: "Devin", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationDigitalOceanAppPlatform: {Name: "Digital Ocean App Platform", Connection: "digital-ocean", OperationName: "DigitalOceanAppPlatform", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationExternalInfisical:       {Name: "Infisical", Connection: "external-infisical", OperationName: "ExternalInfisical", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsDisableSecretDeletion: true},
	DestinationFlyio:                   {Name: "Fly.io", Connection: "flyio", OperationName: "Flyio", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationGCPSecretManager:        {Name: "GCP Secret Manager", Connection: "gcp", OperationName: "GcpSecretManager", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationGitHub:                  {Name: "GitHub", Connection: "github", OperationName: "GitHub", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationGitLab:                  {Name: "GitLab", Connection: "gitlab", OperationName: "GitLab", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationHCVault:                 {Name: "Hashicorp Vault", Connection: "hashicorp-vault", OperationName: "HashicorpVault", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationHasuraCloud:             {Name: "Hasura Cloud", Connection: "hasura-cloud", OperationName: "HasuraCloud", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationHeroku:                  {Name: "Heroku", Connection: "heroku", OperationName: "Heroku", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationHumanitec:               {Name: "Humanitec", Connection: "humanitec", OperationName: "Humanitec", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationJenkins:                 {Name: "Jenkins", Connection: "jenkins", OperationName: "Jenkins", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationKeeper:                  {Name: "Keeper Password Manager", Connection: "keeper", OperationName: "KeeperPasswordManager", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationLaravelForge:            {Name: "Laravel Forge", Connection: "laravel-forge", OperationName: "LaravelForge", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationNetlify:                 {Name: "Netlify", Connection: "netlify", OperationName: "Netlify", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationNorthflank:              {Name: "Northflank", Connection: "northflank", OperationName: "Northflank", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationOCIVault:                {Name: "OCI Vault", Connection: "oci", OperationName: "OciVault", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Enterprise: true, Deferred: true},
	DestinationOctopusDeploy:           {Name: "Octopus Deploy", Connection: "octopus-deploy", OperationName: "OctopusDeploy", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationOna:                     {Name: "Ona", Connection: "ona", OperationName: "Ona", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationOVH:                     {Name: "OVHcloud", Connection: "ovh", OperationName: "Ovh", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationPortainer:               {Name: "Portainer", Connection: "portainer", OperationName: "Portainer", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationQovery:                  {Name: "Qovery", Connection: "qovery", OperationName: "Qovery", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationRailway:                 {Name: "Railway", Connection: "railway", OperationName: "Railway", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationRender:                  {Name: "Render", Connection: "render", OperationName: "Render", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationRundeck:                 {Name: "Rundeck", Connection: "rundeck", OperationName: "Rundeck", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationSnowflake:               {Name: "Snowflake", Connection: "snowflake", OperationName: "Snowflake", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationSpacelift:               {Name: "Spacelift", Connection: "spacelift", OperationName: "Spacelift", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationSupabase:                {Name: "Supabase", Connection: "supabase", OperationName: "Supabase", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationTeamCity:                {Name: "TeamCity", Connection: "teamcity", OperationName: "Teamcity", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationTerraformCloud:          {Name: "Terraform Cloud", Connection: "terraform-cloud", OperationName: "TerraformCloud", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationTravisCI:                {Name: "Travis CI", Connection: "travis-ci", OperationName: "TravisCI", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationTriggerDev:              {Name: "Trigger.dev", Connection: "trigger-dev", OperationName: "TriggerDev", CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationVercel:                  {Name: "Vercel", Connection: "vercel", OperationName: "Vercel", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true},
	DestinationWindmill:                {Name: "Windmill", Connection: "windmill", OperationName: "Windmill", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
	DestinationZabbix:                  {Name: "Zabbix", Connection: "zabbix", OperationName: "Zabbix", CanImportSecrets: true, CanRemoveSecretsOnDeletion: true, SupportsKeySchema: true, SupportsDisableSecretDeletion: true, Deferred: true},
}

// Destinations returns every destination ordered by value.
func Destinations() []Destination {
	out := make([]Destination, 0, len(destinations))
	for d := range destinations {
		out = append(out, d)
	}
	slices.Sort(out)
	return out
}

// ParseDestination returns the destination with this value.
func ParseDestination(value string) (Destination, bool) {
	d := Destination(value)
	_, ok := destinations[d]
	return d, ok
}

// Info returns the destination's description; the zero value for an unknown destination.
func (d Destination) Info() DestinationInfo { return destinations[d] }

func (d Destination) Name() string { return destinations[d].Name }

// ListOptions returns every destination's description sorted by name, as listSecretSyncOptions does.
func ListOptions() []Destination {
	out := Destinations()
	slices.SortStableFunc(out, func(a, b Destination) int {
		return strings.Compare(strings.ToLower(a.Name()), strings.ToLower(b.Name()))
	})
	return out
}
