// Package models holds the secret rotation entities and the rules that decide them.
//
// A rotation owns two generated credentials and keeps one of them active: every rotation
// reissues the inactive one at the provider, writes it into the mapped secrets and flips the
// active index. Providers deferred from this port keep their type so existing rows still list,
// read and delete, while anything that would talk to the provider is refused.
package models

import (
	"encoding/json"
	"reflect"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// Type identifies a rotation provider; the value is the URL segment and the stored type.
type Type string

const (
	TypePostgresCredentials              Type = "postgres-credentials"
	TypeMsSQLCredentials                 Type = "mssql-credentials"
	TypeMySQLCredentials                 Type = "mysql-credentials"
	TypeOracleDBCredentials              Type = "oracledb-credentials"
	TypeAuth0ClientSecret                Type = "auth0-client-secret"
	TypeAzureClientSecret                Type = "azure-client-secret"
	TypeAwsIamUserSecret                 Type = "aws-iam-user-secret"
	TypeLdapPassword                     Type = "ldap-password"
	TypeOktaClientSecret                 Type = "okta-client-secret"
	TypeRedisCredentials                 Type = "redis-credentials"
	TypeMongoDBCredentials               Type = "mongodb-credentials"
	TypeDatabricksServicePrincipalSecret Type = "databricks-service-principal-secret"
	TypeUnixLinuxLocalAccount            Type = "unix-linux-local-account"
	TypeDbtServiceToken                  Type = "dbt-service-token"
	TypeWindowsLocalAccount              Type = "windows-local-account"
	TypeOpenRouterAPIKey                 Type = "open-router-api-key"
	TypeLiteLLMAPIKey                    Type = "litellm-api-key"
	TypeOpenAIServiceAccount             Type = "openai-service-account"
	TypeHpIloLocalAccount                Type = "hp-ilo-local-account"
	TypeSupabaseAPIKey                   Type = "supabase-api-key"
	TypeSalesforceOauthCredentials       Type = "salesforce-oauth-credentials"
	TypeDatadogApplicationKeySecret      Type = "datadog-application-key-secret"
	TypeDatadogAPIKey                    Type = "datadog-api-key"
	TypeConvexAccessKey                  Type = "convex-access-key"
	TypeFireworksAPIKey                  Type = "fireworks-api-key"
	TypeSnowflakeUserKeyPair             Type = "snowflake-user-key-pair"
	TypeCloudflareAPIToken               Type = "cloudflare-api-token"
	TypeCloudflareR2AccessKey            Type = "cloudflare-r2-access-key"
	TypeStripeAPIKey                     Type = "stripe-api-key"
	TypeGcpServiceAccountKey             Type = "gcp-service-account-key"
	TypeClickHouseCredentials            Type = "clickhouse-credentials"
	TypeGitLabServiceAccountToken        Type = "gitlab-service-account-token"
	TypeGitLabGroupAccessToken           Type = "gitlab-group-access-token"
)

// AllTypes lists every rotation type in the order the TS router registers them.
var AllTypes = []Type{
	TypePostgresCredentials, TypeMsSQLCredentials, TypeMySQLCredentials, TypeOracleDBCredentials,
	TypeAuth0ClientSecret, TypeAzureClientSecret, TypeAwsIamUserSecret, TypeLdapPassword,
	TypeOktaClientSecret, TypeRedisCredentials, TypeMongoDBCredentials, TypeDatabricksServicePrincipalSecret,
	TypeUnixLinuxLocalAccount, TypeDbtServiceToken, TypeWindowsLocalAccount, TypeOpenRouterAPIKey,
	TypeLiteLLMAPIKey, TypeOpenAIServiceAccount, TypeHpIloLocalAccount, TypeSupabaseAPIKey,
	TypeSalesforceOauthCredentials, TypeDatadogApplicationKeySecret, TypeDatadogAPIKey, TypeConvexAccessKey,
	TypeFireworksAPIKey, TypeSnowflakeUserKeyPair, TypeCloudflareAPIToken, TypeCloudflareR2AccessKey,
	TypeStripeAPIKey, TypeGcpServiceAccountKey, TypeClickHouseCredentials, TypeGitLabServiceAccountToken,
	TypeGitLabGroupAccessToken,
}

// ParseType accepts a stored or requested type.
func ParseType(value string) (Type, bool) {
	for _, t := range AllTypes {
		if string(t) == value {
			return t, true
		}
	}
	return "", false
}

// Name is the display name (SECRET_ROTATION_NAME_MAP).
func (t Type) Name() string {
	switch t {
	case TypePostgresCredentials:
		return "PostgreSQL Credentials"
	case TypeMsSQLCredentials:
		return "Microsoft SQL Server Credentials"
	case TypeMySQLCredentials:
		return "MySQL Credentials"
	case TypeOracleDBCredentials:
		return "OracleDB Credentials"
	case TypeAuth0ClientSecret:
		return "Auth0 Client Secret"
	case TypeAzureClientSecret:
		return "Azure Client Secret"
	case TypeAwsIamUserSecret:
		return "AWS IAM User Secret"
	case TypeLdapPassword:
		return "LDAP Password"
	case TypeOktaClientSecret:
		return "Okta Client Secret"
	case TypeRedisCredentials:
		return "Redis Credentials"
	case TypeMongoDBCredentials:
		return "MongoDB Credentials"
	case TypeDatabricksServicePrincipalSecret:
		return "Databricks Service Principal Secret"
	case TypeUnixLinuxLocalAccount:
		return "Unix/Linux Local Account"
	case TypeDbtServiceToken:
		return "DBT Service Token"
	case TypeWindowsLocalAccount:
		return "Windows Local Account"
	case TypeOpenRouterAPIKey:
		return "OpenRouter API Key"
	case TypeLiteLLMAPIKey:
		return "LiteLLM API Key"
	case TypeOpenAIServiceAccount:
		return "OpenAI Service Account"
	case TypeHpIloLocalAccount:
		return "HP iLO Local Account"
	case TypeSupabaseAPIKey:
		return "Supabase API Key"
	case TypeSalesforceOauthCredentials:
		return "Salesforce OAuth Credentials"
	case TypeDatadogApplicationKeySecret:
		return "Datadog Application Key"
	case TypeDatadogAPIKey:
		return "Datadog API Key"
	case TypeConvexAccessKey:
		return "Convex Access Key"
	case TypeFireworksAPIKey:
		return "Fireworks Secret"
	case TypeSnowflakeUserKeyPair:
		return "Snowflake User Key Pair"
	case TypeCloudflareAPIToken:
		return "Cloudflare API Token"
	case TypeCloudflareR2AccessKey:
		return "Cloudflare R2 Access Key"
	case TypeStripeAPIKey:
		return "Stripe API Key"
	case TypeGcpServiceAccountKey:
		return "GCP Service Account Key"
	case TypeClickHouseCredentials:
		return "ClickHouse Credentials"
	case TypeGitLabServiceAccountToken:
		return "GitLab Service Account Token"
	case TypeGitLabGroupAccessToken:
		return "GitLab Group Access Token"
	}
	return string(t)
}

// OperationID is the name fragment the TS router builds operation ids from.
func (t Type) OperationID() string {
	return strings.Join(strings.Fields(t.Name()), "")
}

// ConnectionApp is the app connection provider a rotation of this type runs through
// (SECRET_ROTATION_CONNECTION_MAP).
func (t Type) ConnectionApp() string {
	switch t {
	case TypePostgresCredentials:
		return "postgres"
	case TypeMsSQLCredentials:
		return "mssql"
	case TypeMySQLCredentials:
		return "mysql"
	case TypeOracleDBCredentials:
		return "oracledb"
	case TypeAuth0ClientSecret:
		return "auth0"
	case TypeAzureClientSecret:
		return "azure-client-secrets"
	case TypeAwsIamUserSecret:
		return "aws"
	case TypeLdapPassword:
		return "ldap"
	case TypeOktaClientSecret:
		return "okta"
	case TypeRedisCredentials:
		return "redis"
	case TypeMongoDBCredentials:
		return "mongodb"
	case TypeDatabricksServicePrincipalSecret:
		return "databricks"
	case TypeUnixLinuxLocalAccount, TypeHpIloLocalAccount:
		return "ssh"
	case TypeDbtServiceToken:
		return "dbt"
	case TypeWindowsLocalAccount:
		return "smb"
	case TypeOpenRouterAPIKey:
		return "open-router"
	case TypeLiteLLMAPIKey:
		return "litellm"
	case TypeOpenAIServiceAccount:
		return "openai"
	case TypeSupabaseAPIKey:
		return "supabase"
	case TypeSalesforceOauthCredentials:
		return "salesforce"
	case TypeDatadogApplicationKeySecret, TypeDatadogAPIKey:
		return "datadog"
	case TypeConvexAccessKey:
		return "convex"
	case TypeFireworksAPIKey:
		return "fireworks"
	case TypeSnowflakeUserKeyPair:
		return "snowflake"
	case TypeCloudflareAPIToken, TypeCloudflareR2AccessKey:
		return "cloudflare"
	case TypeStripeAPIKey:
		return "stripe"
	case TypeGcpServiceAccountKey:
		return "gcp"
	case TypeClickHouseCredentials:
		return "clickhouse"
	case TypeGitLabServiceAccountToken, TypeGitLabGroupAccessToken:
		return "gitlab"
	}
	return ""
}

// ConnectionApps lists every app connection provider a rotation of this type accepts, its own
// provider first (getSecretRotationConnectionApps).
func (t Type) ConnectionApps() []string {
	if t == TypeHpIloLocalAccount {
		return []string{"ssh", "redfish"}
	}
	return []string{t.ConnectionApp()}
}

// IsSupported reports whether this build can talk to the provider. Deferred providers keep their
// rows readable and deletable, but nothing that reaches the provider runs for them.
func (t Type) IsSupported() bool {
	switch t {
	case TypePostgresCredentials, TypeMsSQLCredentials, TypeMySQLCredentials, TypeOracleDBCredentials,
		TypeAzureClientSecret, TypeAwsIamUserSecret, TypeLdapPassword, TypeRedisCredentials,
		TypeMongoDBCredentials, TypeUnixLinuxLocalAccount, TypeGcpServiceAccountKey:
		return true
	}
	return false
}

// AssertSupported refuses an operation that would reach a deferred provider (port/SCOPE.md).
func (t Type) AssertSupported() error {
	if !t.IsSupported() {
		return errutil.BadRequest("%s is not supported in this version", t.Name())
	}
	return nil
}

// IsLocalAccount: local account rotations can be reconciled through their app connection.
func (t Type) IsLocalAccount() bool {
	return t == TypeUnixLinuxLocalAccount || t == TypeWindowsLocalAccount || t == TypeHpIloLocalAccount
}

// RotatesOnIntervalChange: providers whose credentials carry an expiry derived from the
// interval must rotate when the interval changes (SECRET_ROTATIONS_ROTATED_ON_INTERVAL_CHANGE).
func (t Type) RotatesOnIntervalChange() bool {
	return t == TypeGitLabServiceAccountToken || t == TypeGitLabGroupAccessToken
}

// AssertImmutableParameters refuses an update that changes parameters fixed at creation
// (throwOnImmutableParameterUpdate). A nil next leaves the parameters as they are.
func (t Type) AssertImmutableParameters(current, next json.RawMessage) error {
	if next == nil {
		return nil
	}
	var fields []string
	var message string
	switch t {
	case TypeLdapPassword:
		fields, message = []string{"rotationMethod", "dn"}, "Cannot update rotation method or DN"
	case TypeUnixLinuxLocalAccount, TypeWindowsLocalAccount:
		fields, message = []string{"rotationMethod", "username"}, "Cannot update rotation method or username"
	default:
		return nil
	}
	var cur, upd map[string]any
	_ = json.Unmarshal(current, &cur)
	_ = json.Unmarshal(next, &upd)
	for _, f := range fields {
		if !reflect.DeepEqual(cur[f], upd[f]) {
			return errutil.BadRequest("%s", message)
		}
	}
	return nil
}

// AssertTemporaryParameters refuses a creation missing the one-time input its parameters require:
// an LDAP target principal signs in with its current password on the first rotation.
func (t Type) AssertTemporaryParameters(parameters, temporary json.RawMessage) error {
	if t != TypeLdapPassword {
		return nil
	}
	var params struct {
		RotationMethod string `json:"rotationMethod"`
	}
	var given struct {
		Password string `json:"password"`
	}
	_ = json.Unmarshal(parameters, &params)
	_ = json.Unmarshal(temporary, &given)
	if params.RotationMethod == "target-principal" && given.Password == "" {
		return errutil.Invalid("Password required", "temporaryParameters", "password")
	}
	return nil
}
