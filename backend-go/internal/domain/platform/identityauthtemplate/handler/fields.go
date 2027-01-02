package handler

import (
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/google/uuid"

	identityauthmodels "github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// The request-side template field rules.
// Spec: backend/src/domains/platform/machine-identities/ee/router/auth-template-schemas.ts.

const (
	msgNameRequired        = "Template name is required"
	msgNameMaxLength       = "Template name must be at most 64 characters long"
	msgDiscoveryQuery      = "Remove the query string or fragment from the OIDC discovery URL. Infisical appends /.well-known/openid-configuration to it, which would land inside them."
	msgDiscoveryWellKnown  = "Remove the /.well-known/openid-configuration suffix from the OIDC discovery URL. Infisical appends it automatically."
	wellKnownConfiguration = "/.well-known/openid-configuration"
)

var trailingSlashes = regexp.MustCompile(`/+$`)

type fieldRule func(path string, value any) (any, error)

func invalid(path, message string) error {
	return errutil.Invalid(message, "templateFields", path)
}

func asString(path string, value any) (string, error) {
	s, ok := value.(string)
	if !ok {
		return "", invalid(path, fmt.Sprintf("Expected string, received %s", typeName(value)))
	}
	return s, nil
}

func typeName(value any) string {
	switch value.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case float64:
		return "number"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	default:
		return "string"
	}
}

// text is a string, trimmed when trim is set, between minLen (with its message) and maxLen.
func text(trim bool, minLen int, minMessage string, maxLen int) fieldRule {
	return func(path string, value any) (any, error) {
		s, err := asString(path, value)
		if err != nil {
			return nil, err
		}
		if trim {
			s = strings.TrimSpace(s)
		}
		if len(s) < minLen {
			return nil, invalid(path, minMessage)
		}
		if maxLen > 0 && len(s) > maxLen {
			return nil, invalid(path, fmt.Sprintf("String must contain at most %d character(s)", maxLen))
		}
		return s, nil
	}
}

func nullable(rule fieldRule) fieldRule {
	return func(path string, value any) (any, error) {
		if value == nil {
			return nil, nil
		}
		return rule(path, value)
	}
}

func boolean(path string, value any) (any, error) {
	b, ok := value.(bool)
	if !ok {
		return nil, invalid(path, fmt.Sprintf("Expected boolean, received %s", typeName(value)))
	}
	return b, nil
}

func uuidString(path string, value any) (any, error) {
	s, err := asString(path, value)
	if err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(s); err != nil || len(s) != 36 {
		return nil, invalid(path, "Invalid uuid")
	}
	return s, nil
}

func tokenReviewMode(path string, value any) (any, error) {
	s, err := asString(path, value)
	if err != nil {
		return nil, err
	}
	if s != string(identityauthmodels.KubernetesReviewAPI) && s != string(identityauthmodels.KubernetesReviewGateway) {
		return nil, invalid(path, fmt.Sprintf("Invalid enum value. Expected 'api' | 'gateway', received '%s'", s))
	}
	return s, nil
}

func discoveryURL(path string, value any) (any, error) {
	s, err := asString(path, value)
	if err != nil {
		return nil, err
	}
	s = strings.TrimSpace(s)
	parsed, parseErr := url.Parse(s)
	if parseErr != nil || parsed.Scheme == "" || (parsed.Host == "" && parsed.Opaque == "") {
		return nil, invalid(path, "Invalid url")
	}
	if s == "" {
		return nil, invalid(path, "OIDC discovery URL is required")
	}
	if len(s) > 2048 {
		return nil, invalid(path, "String must contain at most 2048 character(s)")
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, invalid(path, msgDiscoveryQuery)
	}
	s = trailingSlashes.ReplaceAllString(s, "")
	if strings.HasSuffix(s, wellKnownConfiguration) {
		return nil, invalid(path, msgDiscoveryWellKnown)
	}
	return s, nil
}

func audiences(path string, value any) (any, error) {
	s, err := text(true, 0, "", 2048)(path, value)
	if err != nil {
		return nil, err
	}
	formatted, ok := s.(string)
	if !ok {
		return s, nil
	}
	return identityauthmodels.FormatPolicyValues(formatted), nil
}

// fieldRules is every template field's rule; a method's shape picks its keys from here.
var fieldRules = map[string]fieldRule{
	"url":                  text(false, 1, "LDAP URL is required", 0),
	"bindDN":               text(false, 1, "Bind DN is required", 0),
	"bindPass":             text(false, 1, "Bind password is required", 0),
	"searchBase":           text(false, 1, "Search base is required", 0),
	"ldapCaCertificate":    text(true, 0, "", 0),
	"tokenReviewMode":      tokenReviewMode,
	"kubernetesHost":       nullable(text(true, 0, "", 0)),
	"caCert":               text(true, 0, "", 102400),
	"verifyTlsCertificate": boolean,
	"tokenReviewerJwt":     text(true, 0, "", 65536),
	"gatewayId":            nullable(uuidString),
	"gatewayPoolId":        nullable(uuidString),
	"allowedAudience":      text(true, 0, "", 1000),
	"oidcDiscoveryUrl":     discoveryURL,
	"boundIssuer":          text(true, 1, "Issuer is required", 2048),
	"boundAudiences":       audiences,
}

type shape struct {
	keys     []string
	required []string
	defaults map[string]any
}

var createShapes = map[models.Method]shape{
	models.MethodLDAP: {
		keys: []string{"url", "bindDN", "bindPass", "searchBase", "ldapCaCertificate"}, required: []string{"url", "bindDN", "bindPass", "searchBase"},
	},
	models.MethodKubernetes: {
		keys:     []string{"tokenReviewMode", "kubernetesHost", "caCert", "verifyTlsCertificate", "tokenReviewerJwt", "gatewayId", "gatewayPoolId", "allowedAudience"},
		defaults: map[string]any{"tokenReviewMode": "api", "allowedAudience": ""},
	},
	models.MethodOIDC: {
		keys: []string{"oidcDiscoveryUrl", "boundIssuer", "boundAudiences", "caCert"}, required: []string{"oidcDiscoveryUrl", "boundIssuer"},
		defaults: map[string]any{"boundAudiences": ""},
	},
}

// parseCreateFields validates a create's fields for the method; keys the method does not declare
// are dropped.
func parseCreateFields(method models.Method, raw map[string]any) (map[string]any, error) {
	sh := createShapes[method]
	out := map[string]any{}
	for _, key := range sh.keys {
		value, present := raw[key]
		if !present {
			if slices.Contains(sh.required, key) {
				return nil, invalid(key, "Required")
			}
			if def, ok := sh.defaults[key]; ok {
				out[key] = def
			}
			continue
		}
		parsed, err := fieldRules[key](key, value)
		if err != nil {
			return nil, err
		}
		if parsed == nil && value == nil {
			out[key] = nil
			continue
		}
		out[key] = parsed
	}
	if method == models.MethodKubernetes {
		if err := validateKubernetesConnection(out); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func validateKubernetesConnection(fields map[string]any) error {
	str := func(key string) string {
		if s, ok := fields[key].(string); ok {
			return s
		}
		return ""
	}
	conn := identityauthmodels.KubernetesConnectionFields{
		TokenReviewMode: identityauthmodels.KubernetesTokenReviewMode(str("tokenReviewMode")),
		KubernetesHost:  str("kubernetesHost"), CACert: str("caCert"),
		HasGateway: str("gatewayId") != "", HasGatewayPool: str("gatewayPoolId") != "",
	}
	if verify, ok := fields["verifyTlsCertificate"].(bool); ok {
		conn.VerifyTLSCertificate = &verify
	}
	if issues := identityauthmodels.ValidateKubernetesConnection(conn); len(issues) > 0 {
		return invalid(issues[0].Path, issues[0].Message)
	}
	return nil
}

// parsePatchFields validates a partial edit over every method's keys; an unknown key is refused.
// The service checks the keys against the template's method.
func parsePatchFields(raw map[string]any) (map[string]any, error) {
	var unknown []string
	for key := range raw {
		if _, ok := fieldRules[key]; !ok {
			unknown = append(unknown, key)
		}
	}
	if len(unknown) > 0 {
		slices.Sort(unknown)
		return nil, errutil.Invalid(fmt.Sprintf("Unrecognized key(s) in object: '%s'", strings.Join(unknown, "', '")), "templateFields")
	}
	out := map[string]any{}
	for key, value := range raw {
		parsed, err := fieldRules[key](key, value)
		if err != nil {
			return nil, err
		}
		out[key] = parsed
	}
	return out, nil
}
