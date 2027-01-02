package models

import (
	"net/url"
	"regexp"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// External KMS providers and credential types. The strings are stored in
// external_kms.provider and inside the encrypted provider inputs.
const (
	ProviderAws   = "aws"
	ProviderGcp   = "gcp"
	ProviderAzure = "azure"

	AwsCredentialAssumeRole = "assume-role"
	AwsCredentialAccessKey  = "access-key"

	GcpCredentialServiceAccount = "service_account"

	AzureCredentialClientSecret = "client-secret"
)

// The provider input structs carry JSON tags because their JSON encoding is
// what external_kms.encryptedProviderInputs holds, shared with TS pods.

type AwsCredentialData struct {
	AccessKey     string  `json:"accessKey,omitempty"`
	SecretKey     string  `json:"secretKey,omitempty"`
	AssumeRoleArn string  `json:"assumeRoleArn,omitempty"`
	ExternalID    *string `json:"externalId,omitempty"`
}

type AwsCredential struct {
	Type string            `json:"type"`
	Data AwsCredentialData `json:"data"`
}

type AwsInputs struct {
	Credential AwsCredential `json:"credential"`
	AwsRegion  string        `json:"awsRegion"`
	// KmsKeyID is an existing AWS KMS key; when absent one is created.
	KmsKeyID *string `json:"kmsKeyId,omitempty"`
}

type GcpCredential struct {
	Type                    string `json:"type"`
	ProjectID               string `json:"project_id"`
	PrivateKeyID            string `json:"private_key_id"`
	PrivateKey              string `json:"private_key"`
	ClientEmail             string `json:"client_email"`
	ClientID                string `json:"client_id"`
	AuthURI                 string `json:"auth_uri"`
	TokenURI                string `json:"token_uri"`
	AuthProviderX509CertURL string `json:"auth_provider_x509_cert_url"`
	ClientX509CertURL       string `json:"client_x509_cert_url"`
	UniverseDomain          string `json:"universe_domain"`
}

type GcpInputs struct {
	Credential GcpCredential `json:"credential"`
	GcpRegion  string        `json:"gcpRegion"`
	KeyName    string        `json:"keyName"`
}

type AzureCredentialData struct {
	TenantID     string `json:"tenantId"`
	ClientID     string `json:"clientId"`
	ClientSecret string `json:"clientSecret,omitempty"`
}

type AzureCredential struct {
	Type string              `json:"type"`
	Data AzureCredentialData `json:"data"`
}

type AzureInputs struct {
	Credential   AzureCredential `json:"credential"`
	VaultBaseURL string          `json:"vaultBaseUrl"`
	KeyName      string          `json:"keyName"`
}

// ProviderInputs is the inputs of one external KMS; exactly the field named by Type is set.
type ProviderInputs struct {
	Type  string
	Aws   *AwsInputs
	Gcp   *GcpInputs
	Azure *AzureInputs
}

// inputIssues collects validation issues in the shape Zod reports them.
type inputIssues struct {
	prefix []any
	issues []errutil.Issue
}

func (v *inputIssues) add(code, message string, path ...any) {
	full := append(append([]any(nil), v.prefix...), path...)
	v.issues = append(v.issues, errutil.Issue{Code: code, Message: message, Path: full})
}

func (v *inputIssues) required(value *string, path ...any) {
	*value = strings.TrimSpace(*value)
	if *value == "" {
		v.add("too_small", "String must contain at least 1 character(s)", path...)
	}
}

func (v *inputIssues) err() error {
	if len(v.issues) == 0 {
		return nil
	}
	return &errutil.ValidationError{Issues: v.issues}
}

// Validate trims and checks the inputs in place. pathPrefix is where the
// inputs sit in the request body, for the issue paths.
func (i *AwsInputs) Validate(pathPrefix ...any) error {
	v := &inputIssues{prefix: pathPrefix}
	i.validateCredential(v)
	i.AwsRegion = strings.TrimSpace(i.AwsRegion)
	if i.AwsRegion == "" {
		v.add("too_small", "String must contain at least 1 character(s)", "awsRegion")
	}
	if i.KmsKeyID != nil {
		trimmed := strings.TrimSpace(*i.KmsKeyID)
		i.KmsKeyID = &trimmed
	}
	return v.err()
}

func (i *AwsInputs) validateCredential(v *inputIssues) {
	data := &i.Credential.Data
	switch i.Credential.Type {
	case AwsCredentialAccessKey:
		v.required(&data.AccessKey, "credential", "data", "accessKey")
		v.required(&data.SecretKey, "credential", "data", "secretKey")
		data.AssumeRoleArn, data.ExternalID = "", nil
	case AwsCredentialAssumeRole:
		v.required(&data.AssumeRoleArn, "credential", "data", "assumeRoleArn")
		if data.ExternalID != nil {
			v.required(data.ExternalID, "credential", "data", "externalId")
		}
		data.AccessKey, data.SecretKey = "", ""
	default:
		v.add("invalid_union_discriminator", "Invalid discriminator value. Expected 'access-key' | 'assume-role'", "credential", "type")
	}
}

func (i *GcpInputs) Validate(pathPrefix ...any) error {
	v := &inputIssues{prefix: pathPrefix}
	i.Credential.validate(v, "credential")
	i.GcpRegion = strings.TrimSpace(i.GcpRegion)
	i.KeyName = strings.TrimSpace(i.KeyName)
	return v.err()
}

// Validate checks a bare service-account credential (the GCP key listing route).
func (c *GcpCredential) Validate(pathPrefix ...any) error {
	v := &inputIssues{}
	c.validate(v, pathPrefix...)
	return v.err()
}

func (c *GcpCredential) validate(v *inputIssues, path ...any) {
	at := func(field string) []any { return append(append([]any(nil), path...), field) }
	if c.Type != GcpCredentialServiceAccount {
		v.add("invalid_literal", `Invalid literal value, expected "service_account"`, at("type")...)
	}
	fields := []struct {
		name  string
		value string
	}{
		{"project_id", c.ProjectID}, {"private_key_id", c.PrivateKeyID}, {"private_key", c.PrivateKey},
		{"client_email", c.ClientEmail}, {"client_id", c.ClientID}, {"auth_uri", c.AuthURI}, {"token_uri", c.TokenURI},
		{"auth_provider_x509_cert_url", c.AuthProviderX509CertURL}, {"client_x509_cert_url", c.ClientX509CertURL},
	}
	for _, field := range fields {
		if field.value == "" {
			v.add("too_small", "String must contain at least 1 character(s)", at(field.name)...)
		}
	}
	if c.UniverseDomain != "googleapis.com" {
		v.add("invalid_literal", "universe_domain must be 'googleapis.com'", at("universe_domain")...)
	}
}

const azureVaultBaseURLExample = "https://my-vault.vault.azure.net"

var (
	azureKeyVaultHost       = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?\.vault\.azure\.net$`)
	azureManagedHsmHost     = regexp.MustCompile(`\.managedhsm\.`)
	azureSovereignVaultHost = regexp.MustCompile(`\.vault\.(usgovcloudapi\.net|azure\.cn|microsoftazure\.de)$`)
	azureKeyName            = regexp.MustCompile(`^[0-9a-zA-Z-]+$`)
)

// parseAbsoluteURL accepts what the WHATWG URL parser accepts for the cases
// that matter here: a scheme and, for https, a host.
func parseAbsoluteURL(value string) (*url.URL, bool) {
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme == "" {
		return nil, false
	}
	if (parsed.Scheme == "https" || parsed.Scheme == "http") && parsed.Hostname() == "" {
		return nil, false
	}
	return parsed, true
}

// IsValidAzureKeyVaultURL accepts only https://<vault-name>.vault.azure.net:
// the credential's bearer token is sent to this host.
func IsValidAzureKeyVaultURL(value string) bool {
	parsed, ok := parseAbsoluteURL(value)
	if !ok || parsed.Scheme != "https" || parsed.User != nil || parsed.Port() != "" {
		return false
	}
	if parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" || strings.Contains(value, "#") {
		return false
	}
	if parsed.Path != "/" && parsed.Path != "" {
		return false
	}
	return azureKeyVaultHost.MatchString(strings.ToLower(parsed.Hostname()))
}

// AzureVaultBaseURLProblem explains a refused vault URL, or returns "" for an accepted one.
func AzureVaultBaseURLProblem(value string) string {
	if IsValidAzureKeyVaultURL(value) {
		return ""
	}
	generic := "Vault base URL must look like " + azureVaultBaseURLExample + "."
	parsed, ok := parseAbsoluteURL(value)
	if !ok {
		return generic
	}
	host := strings.ToLower(parsed.Hostname())
	if azureManagedHsmHost.MatchString(host) {
		return "Managed HSM isn't supported. Use an Azure Key Vault URL, for example " + azureVaultBaseURLExample + ". Premium vaults hold HSM-backed keys."
	}
	if azureSovereignVaultHost.MatchString(host) {
		return "Azure Government, Azure China and Azure Germany vaults aren't supported. Use a vault in the Azure public cloud, for example " + azureVaultBaseURLExample + "."
	}
	hasPath := parsed.Path != "/" && parsed.Path != ""
	if hasPath && parsed.Scheme == "https" && IsValidAzureKeyVaultURL("https://"+host) {
		return "Enter only the vault URL, for example " + azureVaultBaseURLExample + ", and put the key name in the key name field."
	}
	return generic
}

func (i *AzureInputs) Validate(pathPrefix ...any) error {
	v := &inputIssues{prefix: pathPrefix}
	i.validateCredential(v)
	i.validateVaultBaseURL(v)
	i.validateKeyName(v)
	return v.err()
}

func (i *AzureInputs) validateCredential(v *inputIssues) {
	if i.Credential.Type != AzureCredentialClientSecret {
		v.add("invalid_literal", `Invalid literal value, expected "client-secret"`, "credential", "type")
	}
	data := &i.Credential.Data
	data.TenantID = strings.TrimSpace(data.TenantID)
	data.ClientID = strings.TrimSpace(data.ClientID)
	data.ClientSecret = strings.TrimSpace(data.ClientSecret)
	if _, err := uuid.Parse(data.TenantID); err != nil || len(data.TenantID) != 36 {
		v.add("invalid_string", "Tenant ID must be a UUID", "credential", "data", "tenantId")
	}
	if _, err := uuid.Parse(data.ClientID); err != nil || len(data.ClientID) != 36 {
		v.add("invalid_string", "Client ID must be a UUID", "credential", "data", "clientId")
	}
	if data.ClientSecret == "" {
		v.add("too_small", "Client secret is required", "credential", "data", "clientSecret")
	} else if utf16Length(data.ClientSecret) > 256 {
		v.add("too_big", "String must contain at most 256 character(s)", "credential", "data", "clientSecret")
	}
}

func (i *AzureInputs) validateVaultBaseURL(v *inputIssues) {
	i.VaultBaseURL = strings.TrimSpace(i.VaultBaseURL)
	switch {
	case i.VaultBaseURL == "":
		v.add("too_small", "String must contain at least 1 character(s)", "vaultBaseUrl")
	case utf16Length(i.VaultBaseURL) > 255:
		v.add("too_big", "String must contain at most 255 character(s)", "vaultBaseUrl")
	}
	if problem := AzureVaultBaseURLProblem(i.VaultBaseURL); problem != "" {
		v.add("custom", problem, "vaultBaseUrl")
		return
	}
	parsed, _ := parseAbsoluteURL(i.VaultBaseURL)
	i.VaultBaseURL = "https://" + strings.ToLower(parsed.Hostname())
}

func (i *AzureInputs) validateKeyName(v *inputIssues) {
	i.KeyName = strings.TrimSpace(i.KeyName)
	switch {
	case i.KeyName == "":
		v.add("too_small", "Key name is required", "keyName")
	case utf16Length(i.KeyName) > 127:
		v.add("too_big", "String must contain at most 127 character(s)", "keyName")
	}
	if !azureKeyName.MatchString(i.KeyName) {
		v.add("invalid_string", "Key name can only contain letters, digits and hyphens", "keyName")
	}
}

// Validate checks whichever provider's inputs are set.
func (p *ProviderInputs) Validate(pathPrefix ...any) error {
	switch p.Type {
	case ProviderAws:
		if p.Aws != nil {
			return p.Aws.Validate(pathPrefix...)
		}
	case ProviderGcp:
		if p.Gcp != nil {
			return p.Gcp.Validate(pathPrefix...)
		}
	case ProviderAzure:
		if p.Azure != nil {
			return p.Azure.Validate(pathPrefix...)
		}
	}
	return ruleViolation("Invalid KMS provider.")
}

// The sanitized shapes are what the API returns: provider inputs without secrets.

type SanitizedAwsCredentialData struct {
	AccessKey     string
	AssumeRoleArn string
	ExternalID    *string
}

type SanitizedAwsInputs struct {
	CredentialType string
	Credential     SanitizedAwsCredentialData
	AwsRegion      string
	KmsKeyID       *string
}

func (i *AwsInputs) Sanitized() SanitizedAwsInputs {
	return SanitizedAwsInputs{
		CredentialType: i.Credential.Type,
		Credential: SanitizedAwsCredentialData{
			AccessKey: i.Credential.Data.AccessKey, AssumeRoleArn: i.Credential.Data.AssumeRoleArn, ExternalID: i.Credential.Data.ExternalID,
		},
		AwsRegion: i.AwsRegion, KmsKeyID: i.KmsKeyID,
	}
}
