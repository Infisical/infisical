package models

import "github.com/infisical/api/internal/domain/pam/accounttype"

// sanitizedCredentialFields are the credential fields a read may show, per type (sanitizedCredentials in
// pam-account-schemas.ts); everything else is a secret only the reveal route returns.
var sanitizedCredentialFields = map[accounttype.Type][]string{
	accounttype.Postgres:          {"authMethod", "username", "awsRegion", "roleArn"},
	accounttype.CockroachDB:       {"username"},
	accounttype.MySQL:             {"username"},
	accounttype.MsSQL:             {"authMethod", "username", "domain", "realm", "kdcAddress", "spn"},
	accounttype.OracleDB:          {"username"},
	accounttype.MongoDB:           {"username"},
	accounttype.Redis:             {"username"},
	accounttype.Snowflake:         {"authMethod", "username"},
	accounttype.ClickHouse:        {"username"},
	accounttype.SSH:               {"authMethod", "username"},
	accounttype.Kubernetes:        {"authMethod", "namespace", "serviceAccountName"},
	accounttype.GcpServiceAccount: {"authMethod"},
	accounttype.Windows:           {"username"},
	accounttype.WindowsAd:         {"username"},
	accounttype.AwsIam:            {},
	accounttype.AzureCli:          {"clientId"},
}

// legacyAuthMethods is the authMethod of rows stored before the type had one.
var legacyAuthMethods = map[accounttype.Type]string{accounttype.Postgres: "password"}

// NormalizeCredentials fills the authMethod of credentials stored before the type had one.
func NormalizeCredentials(t accounttype.Type, credentials map[string]any) map[string]any {
	fallback, ok := legacyAuthMethods[t]
	if _, has := credentials["authMethod"]; !ok || has {
		return credentials
	}
	out := make(map[string]any, len(credentials)+1)
	for k, v := range credentials {
		out[k] = v
	}
	out["authMethod"] = fallback
	return out
}

// SanitizeCredentials keeps only the fields a read may show.
func SanitizeCredentials(t accounttype.Type, credentials map[string]any) map[string]any {
	credentials = NormalizeCredentials(t, credentials)
	out := map[string]any{}
	for _, field := range sanitizedCredentialFields[t] {
		if v, ok := credentials[field]; ok && v != nil {
			out[field] = v
		}
	}
	return out
}

// WebAccessUnavailableReason is why a browser session cannot open the account, or nil when it can.
func WebAccessUnavailableReason(t accounttype.Type, connectionDetails map[string]any) *string {
	if t != accounttype.ClickHouse {
		return nil
	}
	if _, ok := connectionDetails["port"]; ok {
		return nil
	}
	reason := "Web access needs ClickHouse's HTTP interface. Set an HTTP port on this account, or connect with a native client through the CLI."
	return &reason
}
