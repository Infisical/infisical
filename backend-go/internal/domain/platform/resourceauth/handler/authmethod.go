// Package handler holds what the owner routers (gateway, relay, KMIP, Agent
// Vault) share for their "auth method" routes: the response wire shape, the
// input field rules and the audit metadata (ce/router). Resource auth mounts
// no route of its own.
package handler

import (
	"encoding/json"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/errutil"
)

type awsConfig struct {
	ID                   string    `json:"id"`
	AllowedPrincipalArns string    `json:"allowedPrincipalArns"`
	AllowedAccountIDs    string    `json:"allowedAccountIds"`
	CreatedAt            time.Time `json:"createdAt"`
	UpdatedAt            time.Time `json:"updatedAt"`
}

type gcpConfig struct {
	ID                     string    `json:"id"`
	Type                   string    `json:"type"`
	AllowedServiceAccounts string    `json:"allowedServiceAccounts"`
	AllowedProjects        string    `json:"allowedProjects"`
	AllowedZones           string    `json:"allowedZones"`
	CreatedAt              time.Time `json:"createdAt"`
	UpdatedAt              time.Time `json:"updatedAt"`
}

type kubernetesConfig struct {
	ID                   string    `json:"id"`
	KubernetesHost       string    `json:"kubernetesHost"`
	TokenReviewMode      string    `json:"tokenReviewMode"`
	GatewayID            *string   `json:"gatewayId"`
	GatewayPoolID        *string   `json:"gatewayPoolId"`
	AllowedNamespaces    string    `json:"allowedNamespaces"`
	AllowedNames         string    `json:"allowedNames"`
	AllowedAudience      string    `json:"allowedAudience"`
	VerifyTLSCertificate bool      `json:"verifyTlsCertificate"`
	CaCertificate        string    `json:"caCertificate"`
	HasTokenReviewerJwt  bool      `json:"hasTokenReviewerJwt"`
	CreatedAt            time.Time `json:"createdAt"`
	UpdatedAt            time.Time `json:"updatedAt"`
}

type identityConfig struct {
	IdentityID   string  `json:"identityId"`
	IdentityName *string `json:"identityName"`
}

// AuthMethodView is the response body of every "auth method" route:
// {"method": ..., "config": {...}}, the config shaped by the method and {}
// for the token method.
type AuthMethodView struct {
	Method string `json:"method" enum:"aws,gcp,kubernetes,token,identity"`
	Config any    `json:"config"`
}

func optional(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// NewAuthMethodView converts the service's view to its wire shape.
func NewAuthMethodView(view *service.AuthMethodView) AuthMethodView {
	wire := AuthMethodView{Method: string(view.Method), Config: struct{}{}}
	switch {
	case view.Aws != nil:
		wire.Config = awsConfig{
			ID: view.Aws.ID, AllowedPrincipalArns: view.Aws.AllowedPrincipalArns, AllowedAccountIDs: view.Aws.AllowedAccountIDs,
			CreatedAt: view.Aws.CreatedAt, UpdatedAt: view.Aws.UpdatedAt,
		}
	case view.Gcp != nil:
		wire.Config = gcpConfig{
			ID: view.Gcp.ID, Type: string(view.Gcp.Type), AllowedServiceAccounts: view.Gcp.AllowedServiceAccounts,
			AllowedProjects: view.Gcp.AllowedProjects, AllowedZones: view.Gcp.AllowedZones,
			CreatedAt: view.Gcp.CreatedAt, UpdatedAt: view.Gcp.UpdatedAt,
		}
	case view.Kubernetes != nil:
		k := view.Kubernetes
		wire.Config = kubernetesConfig{
			ID: k.ID, KubernetesHost: k.KubernetesHost, TokenReviewMode: string(k.TokenReviewMode),
			GatewayID: optional(k.GatewayID), GatewayPoolID: optional(k.GatewayPoolID),
			AllowedNamespaces: k.AllowedNamespaces, AllowedNames: k.AllowedNames, AllowedAudience: k.AllowedAudience,
			VerifyTLSCertificate: k.VerifyTLSCertificate, CaCertificate: k.CaCertificate, HasTokenReviewerJwt: k.HasTokenReviewerJwt,
			CreatedAt: k.CreatedAt, UpdatedAt: k.UpdatedAt,
		}
	case view.Identity != nil:
		wire.Config = identityConfig{IdentityID: view.Identity.IdentityID, IdentityName: view.Identity.IdentityName}
	}
	return wire
}

// AuditMetadata is the metadata of the auth-method audit events of a gateway,
// relay or KMIP server. The field names are frozen.
func AuditMetadata(resource models.ResourceRef, resourceName string, view *service.AuthMethodView) map[string]any {
	metadata := map[string]any{
		"resourceType": string(resource.Type), "resourceId": resource.ID, "resourceName": resourceName, "method": string(view.Method),
	}
	switch {
	case view.Aws != nil:
		metadata["methodConfigId"] = view.Aws.ID
		metadata["allowedPrincipalArns"] = view.Aws.AllowedPrincipalArns
		metadata["allowedAccountIds"] = view.Aws.AllowedAccountIDs
	case view.Gcp != nil:
		metadata["methodConfigId"] = view.Gcp.ID
		metadata["gcpAuthType"] = string(view.Gcp.Type)
		metadata["allowedServiceAccounts"] = view.Gcp.AllowedServiceAccounts
		metadata["allowedProjects"] = view.Gcp.AllowedProjects
		metadata["allowedZones"] = view.Gcp.AllowedZones
	case view.Kubernetes != nil:
		metadata["methodConfigId"] = view.Kubernetes.ID
		metadata["kubernetesHost"] = view.Kubernetes.KubernetesHost
		metadata["allowedNamespaces"] = view.Kubernetes.AllowedNamespaces
		metadata["allowedNames"] = view.Kubernetes.AllowedNames
		metadata["allowedAudience"] = view.Kubernetes.AllowedAudience
	default:
		metadata["methodConfigId"] = resource.ID
	}
	return metadata
}

// LoginRefusalDetails is what an owner router writes to its login-failed
// audit event for a refused login; ok is false for any other error.
func LoginRefusalDetails(err error) (details json.RawMessage, ok bool) {
	refusal, isRefusal := asRefusal(err)
	if !isRefusal {
		return nil, false
	}
	raw, marshalErr := json.Marshal(refusal.Details)
	return raw, marshalErr == nil
}

var (
	twelveDigits        = regexp.MustCompile(`^\d{12}$`)
	principalArn        = regexp.MustCompile(`^arn:aws(?:-us-gov)?:(iam|sts)::\d{12}:(user/[a-zA-Z0-9_.@+*/-]+|role/[a-zA-Z0-9_.@+*/-]+|assumed-role/[a-zA-Z0-9_.@+*/-]+|\*)$`)
	serviceAccountEntry = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,99}@[a-z0-9][a-z0-9.-]{0,99}\.gserviceaccount\.com$`)
	projectEntry        = regexp.MustCompile(`^[a-z][a-z0-9-]{4,28}[a-z0-9]$`)
	zoneEntry           = regexp.MustCompile(`^[a-z]([a-z0-9-]{0,62}[a-z0-9])?$`)
	// Namespaces are RFC 1123 labels; service account names are RFC 1123 subdomains, which also permit dots.
	// Bounding the character set keeps an entry from matching more than it looks like it does as a wildcard.
	namespaceEntry = regexp.MustCompile(`^[a-z0-9*]([a-z0-9*-]{0,61}[a-z0-9*])?$`)
	nameEntry      = regexp.MustCompile(`^[a-z0-9*]([a-z0-9*.-]{0,251}[a-z0-9*])?$`)
)

func tooLong(max int, field string) error {
	return &errutil.ValidationError{Issues: []errutil.Issue{{
		Code: "too_big", Message: "String must contain at most " + itoa(max) + " character(s)", Path: []any{field},
	}}}
}

func itoa(n int) string {
	raw, _ := json.Marshal(n)
	return string(raw)
}

// NormalizeAccountIDs trims the list and rewrites it as "id, id"; every entry must be a 12-digit account id.
func NormalizeAccountIDs(value, field string) (string, error) {
	value = strings.TrimSpace(value)
	if len(value) > 4096 {
		return "", tooLong(4096, field)
	}
	if value == "" {
		return "", nil
	}
	entries := strings.Split(value, ",")
	for i, entry := range entries {
		entries[i] = strings.TrimSpace(entry)
		if !twelveDigits.MatchString(entries[i]) {
			return "", errutil.Invalid("Each account ID must be a 12-digit number.", field)
		}
	}
	return strings.Join(entries, ", "), nil
}

// NormalizePrincipalArns trims the list and rewrites it as "arn, arn"; every entry must be an IAM or STS principal ARN.
func NormalizePrincipalArns(value, field string) (string, error) {
	value = strings.TrimSpace(value)
	if len(value) > 4096 {
		return "", tooLong(4096, field)
	}
	if value == "" {
		return "", nil
	}
	entries := strings.Split(value, ",")
	for i, entry := range entries {
		entries[i] = strings.TrimSpace(entry)
		if !principalArn.MatchString(entries[i]) {
			return "", errutil.Invalid("Each ARN must be in the format of 'arn:aws:iam::123456789012:user/UserName', 'arn:aws:iam::123456789012:role/RoleName', or 'arn:aws:iam::123456789012:*', 'arn:aws:sts::123456789012:assumed-role/RoleName'. GovCloud ARNs (arn:aws-us-gov:...) are also supported.", field)
		}
	}
	return strings.Join(entries, ", "), nil
}

func csvOf(value, field string, pattern *regexp.Regexp, label, allowed string) (string, error) {
	value = strings.TrimSpace(value)
	if len(value) > 1024 {
		return "", tooLong(1024, field)
	}
	for _, entry := range strings.Split(value, ",") {
		if entry = strings.TrimSpace(entry); entry != "" && !pattern.MatchString(entry) {
			return "", errutil.Invalid(label+" must be a comma-separated list of "+allowed, field)
		}
	}
	return value, nil
}

func ValidateAllowedServiceAccounts(value, field string) (string, error) {
	return csvOf(value, field, serviceAccountEntry, "Allowed service accounts",
		"GCP service account emails, for example my-sa@my-project.iam.gserviceaccount.com")
}

func ValidateAllowedProjects(value, field string) (string, error) {
	return csvOf(value, field, projectEntry, "Allowed projects", "GCP project IDs")
}

func ValidateAllowedZones(value, field string) (string, error) {
	return csvOf(value, field, zoneEntry, "Allowed zones", "GCP zone names, for example us-central1-a")
}

func ValidateAllowedNamespaces(value, field string) (string, error) {
	return csvOf(value, field, namespaceEntry, "Allowed namespaces", `lowercase Kubernetes namespace names, optionally containing "*" wildcards`)
}

func ValidateAllowedNames(value, field string) (string, error) {
	return csvOf(value, field, nameEntry, "Allowed service account names",
		`lowercase Kubernetes service account names, optionally containing "*" wildcards`)
}

// NormalizeKubernetesHost returns the canonical https://host[:port] and
// refuses anything that is not a bare API server address. The scheme is
// matched case-insensitively, so "HTTP://x" cannot slip past the https-only check.
func NormalizeKubernetesHost(value, field string) (string, error) {
	raw := strings.TrimSpace(value)
	if raw == "" {
		return "", &errutil.ValidationError{Issues: []errutil.Issue{{
			Code: "too_small", Message: "String must contain at least 1 character(s)", Path: []any{field},
		}}}
	}
	if len(raw) > 255 {
		return "", tooLong(255, field)
	}
	lowered := strings.ToLower(raw)
	hasScheme := strings.HasPrefix(lowered, "https://")
	if strings.Contains(lowered, "://") && !hasScheme {
		return "", errutil.Invalid("Kubernetes host must use https", field)
	}
	if !hasScheme {
		raw = "https://" + raw
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" || parsed.Hostname() == "" {
		return "", errutil.Invalid("Kubernetes host must be a valid URL, for example https://my-cluster.example.com:6443", field)
	}
	if parsed.User != nil {
		return "", errutil.Invalid("Kubernetes host must not include credentials", field)
	}
	if (parsed.Path != "" && parsed.Path != "/") || parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" || strings.HasSuffix(raw, "#") {
		return "", errutil.Invalid("Kubernetes host must be the API server address only, with no path, for example https://my-cluster.example.com:6443", field)
	}
	host := strings.ToLower(parsed.Host)
	// WHATWG URL drops the default port.
	host = strings.TrimSuffix(host, ":443")
	return "https://" + host, nil
}
