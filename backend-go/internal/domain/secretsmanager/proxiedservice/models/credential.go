package models

import (
	"fmt"
	"slices"
	"strings"
)

// CredentialRole is how the proxy applies a credential to a request.
type CredentialRole string

const (
	RoleHeaderRewrite          CredentialRole = "header-rewrite"
	RoleCredentialSubstitution CredentialRole = "credential-substitution"
)

// HeaderPurpose marks a header-rewrite credential as one half of a basic auth header.
type HeaderPurpose string

const (
	HeaderPurposeUsername HeaderPurpose = "username"
	HeaderPurposePassword HeaderPurpose = "password"
)

// SubstitutionSurface is a part of the request where a placeholder is replaced.
type SubstitutionSurface string

const (
	SurfaceHeader SubstitutionSurface = "header"
	SurfacePath   SubstitutionSurface = "path"
	SurfaceQuery  SubstitutionSurface = "query"
	SurfaceBody   SubstitutionSurface = "body"
)

// Credential is one secret a proxied service puts on the wire. An empty string means the field
// is not set. ID and ServiceID are empty until the credential is stored.
type Credential struct {
	ID        string
	ServiceID string

	SecretKey          string
	DynamicSecretName  string
	DynamicSecretField string

	Role                 CredentialRole
	HeaderName           string
	HeaderPrefix         *string
	HeaderPurpose        HeaderPurpose
	PlaceholderKey       string
	PlaceholderValue     string
	SubstitutionSurfaces []SubstitutionSurface
}

// CredentialIssue is one broken rule. Path locates it inside the credentials array and is empty
// when the rule is about the set as a whole.
type CredentialIssue struct {
	Message string
	Path    []any
}

// CredentialIssues checks a full set of credentials: each one alone, then the rules between them.
func CredentialIssues(credentials []Credential) []CredentialIssue {
	var issues []CredentialIssue
	for i, c := range credentials {
		for _, message := range c.issues() {
			issues = append(issues, CredentialIssue{Message: message, Path: []any{i}})
		}
	}
	return append(issues, setIssues(credentials)...)
}

func (c Credential) issues() []string {
	var issues []string
	if (c.SecretKey != "") == (c.DynamicSecretName != "") {
		issues = append(issues, "Provide exactly one of secretKey or dynamicSecretName")
	}
	switch {
	case c.DynamicSecretName != "" && c.DynamicSecretField == "":
		issues = append(issues, "dynamicSecretField is required when dynamicSecretName is set")
	case c.DynamicSecretName == "" && c.DynamicSecretField != "":
		issues = append(issues, "dynamicSecretField is only valid with dynamicSecretName")
	}

	hasPrefix := c.HeaderPrefix != nil && *c.HeaderPrefix != ""
	switch {
	case c.Role != RoleHeaderRewrite:
		if c.PlaceholderKey == "" || c.PlaceholderValue == "" || c.SubstitutionSurfaces == nil {
			issues = append(issues, "Credential substitution requires placeholderKey, placeholderValue, and substitutionSurfaces")
		}
	case c.HeaderPurpose != "":
		if c.HeaderName != "" || hasPrefix {
			issues = append(issues, "headerPurpose cannot be combined with headerName or headerPrefix")
		}
	case c.HeaderName == "":
		issues = append(issues, "Header rewriting requires either headerName or headerPurpose")
	}
	return issues
}

func setIssues(credentials []Credential) []CredentialIssue {
	var issues []CredentialIssue
	var headerNames, repeatedHeaders, placeholderKeys, placeholderValues []string
	usernames, passwords := 0, 0

	for i, c := range credentials {
		if c.Role == RoleHeaderRewrite {
			switch {
			case c.HeaderPurpose == HeaderPurposeUsername:
				usernames++
			case c.HeaderPurpose == HeaderPurposePassword:
				passwords++
			case c.HeaderName != "":
				name := strings.ToLower(c.HeaderName)
				if slices.Contains(headerNames, name) && !slices.Contains(repeatedHeaders, name) {
					repeatedHeaders = append(repeatedHeaders, name)
				}
				headerNames = append(headerNames, name)
			}
			continue
		}
		if c.PlaceholderKey != "" {
			if slices.Contains(placeholderKeys, c.PlaceholderKey) {
				issues = append(issues, CredentialIssue{
					Message: fmt.Sprintf(`Duplicate placeholder env var "%s"`, c.PlaceholderKey),
					Path:    []any{i, "placeholderKey"},
				})
			}
			placeholderKeys = append(placeholderKeys, c.PlaceholderKey)
		}
		if c.PlaceholderValue != "" {
			if slices.Contains(placeholderValues, c.PlaceholderValue) {
				issues = append(issues, CredentialIssue{
					Message: "Two credentials share the same placeholder value",
					Path:    []any{i, "placeholderValue"},
				})
			}
			placeholderValues = append(placeholderValues, c.PlaceholderValue)
		}
	}

	// In the order each header was first seen, as the TS map iterates.
	for _, name := range headerNames {
		if i := slices.Index(repeatedHeaders, name); i != -1 {
			issues = append(issues, CredentialIssue{Message: fmt.Sprintf(`Header "%s" is set by more than one credential`, name)})
			repeatedHeaders = slices.Delete(repeatedHeaders, i, i+1)
		}
	}
	if usernames > 1 || passwords > 1 {
		issues = append(issues, CredentialIssue{Message: "Basic auth allows at most one username and one password credential"})
	}
	if passwords > 0 && usernames == 0 {
		issues = append(issues, CredentialIssue{Message: "Basic auth password requires a username credential"})
	}
	if usernames+passwords > 0 && len(headerNames) > 0 {
		issues = append(issues, CredentialIssue{Message: "Basic auth cannot be combined with other header-rewrite credentials on the same service"})
	}
	return issues
}

// SecretKeys lists the distinct static secrets the credentials reference, in first-use order.
func SecretKeys(credentials []Credential) []string {
	var keys []string
	for _, c := range credentials {
		if c.SecretKey != "" && !slices.Contains(keys, c.SecretKey) {
			keys = append(keys, c.SecretKey)
		}
	}
	return keys
}

// DynamicSecretNames lists the distinct dynamic secrets the credentials reference, in first-use order.
func DynamicSecretNames(credentials []Credential) []string {
	var names []string
	for _, c := range credentials {
		if c.DynamicSecretName != "" && !slices.Contains(names, c.DynamicSecretName) {
			names = append(names, c.DynamicSecretName)
		}
	}
	return names
}

// brokerableFields lists, per dynamic secret provider the proxy can broker over HTTP, the lease
// outputs it may put on the wire. Keep in sync with
// frontend/src/components/proxied-services/forms/brokerableDynamicSecrets.ts.
var brokerableFields = map[string][]string{
	"kubernetes":      {"TOKEN"},
	"github":          {"TOKEN"},
	"gcp-iam":         {"TOKEN"},
	"ibm-api-connect": {"CLIENT_ID", "CLIENT_SECRET"},
	"elastic-search":  {"DB_USERNAME", "DB_PASSWORD"},
	"clickhouse":      {"DB_USERNAME", "DB_PASSWORD"},
	"couchbase":       {"username", "password"},
	"rabbit-mq":       {"DB_USERNAME", "DB_PASSWORD"},
	"snowflake":       {"DB_USERNAME", "DB_PASSWORD"},
	"milvus":          {"DB_USERNAME", "DB_PASSWORD"},
	"azure-entra-id":  {"email", "password"},
	"totp":            {"TOTP"},
}

// BrokerableFields returns the lease outputs of a dynamic secret provider that can be brokered;
// ok is false for a provider that cannot be brokered at all.
func BrokerableFields(provider string) (fields []string, ok bool) {
	fields, ok = brokerableFields[provider]
	return fields, ok
}
