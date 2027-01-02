package models_test

import (
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/models"
)

// Ported from proxied-service-schemas.test.ts. The grammar mirrors the agent proxy CLI matcher
// (packages/agentproxy/match.go).
func TestHostPatternIssues_Accepts(t *testing.T) {
	for _, pattern := range []string{
		"api.stripe.com", "localhost", "*.github.com", "127.0.0.1", "10.0.0.1", "my-api.example.com",
		"api2.example.com", "API.Stripe.COM", "api.stripe.com:443", "api.stripe.com:1", "127.0.0.1:65535",
		"api.stripe.com/v1/*", "internal.corp.com:3000/api/*", "api.stripe.com/weird!!/path",
		"api.stripe.com, dashboard.stripe.com", "*.stripe.com, *.github.com", "*.stripe.com:443/v1/*",
		"  api.stripe.com ,  b.example.com ", "[::1]", "[2001:db8::1]:8443", "[fe80::1]/v1/*", "api.stripe.com:07",
		strings.Repeat("a", 240) + ".example.com",
	} {
		if issues := models.HostPatternIssues(pattern); len(issues) != 0 {
			t.Errorf("%q rejected: %v", pattern, issues)
		}
	}
}

func TestHostPatternIssues_Rejects(t *testing.T) {
	for _, pattern := range []string{
		"-api.com", "api-.com", "api_v1.com", "api..com", "api.com.", "*", "*api.com", "a*.com", "*.*.com", ":443",
		"/v1/*", "api b.com", "api.stripe.com:0", "api.stripe.com:65536", "api.stripe.com:abc", "api.stripe.com:-1",
		"api.stripe.com:", "::1", "[::1", "[not-an-ip]", "[::1]:70000", "[::1]foo", "[::1]:abc",
		"api.stripe.com:443:8080", "[127.0.0.1]", ",api.stripe.com",
	} {
		if issues := models.HostPatternIssues(pattern); len(issues) == 0 {
			t.Errorf("%q accepted", pattern)
		}
	}
}

func TestHostPatternIssues_NamesTheBrokenRule(t *testing.T) {
	for pattern, want := range map[string]string{
		"api.stripe.com,":          "Host pattern has an empty entry",
		"api.stripe.com,,b.com":    "Host pattern has an empty entry",
		"https://api.stripe.com":   `"https://api.stripe.com" must not include a scheme (e.g. https://)`,
		"api.stripe.com:abc":       `"api.stripe.com:abc" has an invalid port`,
		"api.stripe.com, bad_host": `"bad_host" is not a valid host pattern`,
		"[::1":                     `"[::1" has an unclosed IPv6 bracket`,
		"[not-an-ip]":              `"[not-an-ip]" is not a valid IPv6 address`,
	} {
		issues := models.HostPatternIssues(pattern)
		if len(issues) == 0 || issues[0] != want {
			t.Errorf("%q: issues = %v, want first %q", pattern, issues, want)
		}
	}
}

func header(secretKey, name string) models.Credential {
	return models.Credential{SecretKey: secretKey, Role: models.RoleHeaderRewrite, HeaderName: name}
}

func basicAuth(secretKey string, purpose models.HeaderPurpose) models.Credential {
	return models.Credential{SecretKey: secretKey, Role: models.RoleHeaderRewrite, HeaderPurpose: purpose}
}

func substitution(secretKey, key, value string) models.Credential {
	return models.Credential{
		SecretKey: secretKey, Role: models.RoleCredentialSubstitution, PlaceholderKey: key, PlaceholderValue: value,
		SubstitutionSurfaces: []models.SubstitutionSurface{models.SurfaceHeader},
	}
}

func TestCredentialIssues(t *testing.T) {
	dynamic := func(name, field string, purpose models.HeaderPurpose) models.Credential {
		return models.Credential{DynamicSecretName: name, DynamicSecretField: field, Role: models.RoleHeaderRewrite, HeaderPurpose: purpose}
	}
	both := header("API_KEY", "Authorization")
	both.DynamicSecretName, both.DynamicSecretField = "db", "TOKEN"
	staticWithField := header("API_KEY", "Authorization")
	staticWithField.DynamicSecretField = "TOKEN"
	dynamicSubstitution := substitution("", "API_KEY", "placeholder")
	dynamicSubstitution.DynamicSecretName, dynamicSubstitution.DynamicSecretField = "github", "TOKEN"
	purposeWithName := basicAuth("USER", models.HeaderPurposeUsername)
	purposeWithName.HeaderName = "Authorization"

	cases := []struct {
		name        string
		credentials []models.Credential
		want        []string
	}{
		{"a static secret", []models.Credential{header("API_KEY", "Authorization")}, nil},
		{"a dynamic secret with a field", []models.Credential{{DynamicSecretName: "github", DynamicSecretField: "TOKEN", Role: models.RoleHeaderRewrite, HeaderName: "Authorization"}}, nil},
		{"neither a static nor a dynamic secret", []models.Credential{header("", "Authorization")}, []string{"Provide exactly one of secretKey or dynamicSecretName"}},
		{"both a static and a dynamic secret", []models.Credential{both}, []string{"Provide exactly one of secretKey or dynamicSecretName"}},
		{"a dynamic secret without a field", []models.Credential{{DynamicSecretName: "github", Role: models.RoleHeaderRewrite, HeaderName: "Authorization"}}, []string{"dynamicSecretField is required when dynamicSecretName is set"}},
		{"a static secret with a dynamic field", []models.Credential{staticWithField}, []string{"dynamicSecretField is only valid with dynamicSecretName"}},
		{"one dynamic secret for both halves of basic auth", []models.Credential{dynamic("db", "DB_USERNAME", models.HeaderPurposeUsername), dynamic("db", "DB_PASSWORD", models.HeaderPurposePassword)}, nil},
		{"a dynamic substitution", []models.Credential{dynamicSubstitution}, nil},
		{"a username alone", []models.Credential{basicAuth("USER", models.HeaderPurposeUsername)}, nil},
		{"a username and a password", []models.Credential{basicAuth("USER", models.HeaderPurposeUsername), basicAuth("PASS", models.HeaderPurposePassword)}, nil},
		{"a password alone", []models.Credential{basicAuth("PASS", models.HeaderPurposePassword)}, []string{"Basic auth password requires a username credential"}},
		{"two usernames", []models.Credential{basicAuth("A", models.HeaderPurposeUsername), basicAuth("B", models.HeaderPurposeUsername)}, []string{"Basic auth allows at most one username and one password credential"}},
		{"basic auth next to another header", []models.Credential{basicAuth("A", models.HeaderPurposeUsername), header("B", "X-Api-Key")}, []string{"Basic auth cannot be combined with other header-rewrite credentials on the same service"}},
		{"a purpose with a header name", []models.Credential{purposeWithName}, []string{"headerPurpose cannot be combined with headerName or headerPrefix"}},
		{"a header rewrite without a header", []models.Credential{header("A", "")}, []string{"Header rewriting requires either headerName or headerPurpose"}},
		{"a substitution without surfaces", []models.Credential{{SecretKey: "A", Role: models.RoleCredentialSubstitution, PlaceholderKey: "K", PlaceholderValue: "v"}}, []string{"Credential substitution requires placeholderKey, placeholderValue, and substitutionSurfaces"}},
		{"one header set twice, in any case", []models.Credential{header("A", "Authorization"), header("B", "authorization")}, []string{`Header "authorization" is set by more than one credential`}},
		{"one placeholder variable twice", []models.Credential{substitution("A", "KEY", "one"), substitution("B", "KEY", "two")}, []string{`Duplicate placeholder env var "KEY"`}},
		{"one placeholder value twice", []models.Credential{substitution("A", "K1", "same"), substitution("B", "K2", "same")}, []string{"Two credentials share the same placeholder value"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var got []string
			for _, issue := range models.CredentialIssues(tc.credentials) {
				got = append(got, issue.Message)
			}
			if strings.Join(got, "|") != strings.Join(tc.want, "|") {
				t.Fatalf("issues = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestCredentialIssues_LocateTheCredential(t *testing.T) {
	issues := models.CredentialIssues([]models.Credential{substitution("A", "KEY", "one"), substitution("B", "KEY", "two"), header("", "X")})
	if len(issues) != 2 {
		t.Fatalf("issues = %+v", issues)
	}
	if p := issues[0].Path; len(p) != 1 || p[0] != 2 {
		t.Errorf("path of the credential's own issue = %v", p)
	}
	if p := issues[1].Path; len(p) != 2 || p[0] != 1 || p[1] != "placeholderKey" {
		t.Errorf("path of the duplicate = %v", p)
	}
}

func TestBrokerableFields(t *testing.T) {
	for _, provider := range []string{"sql-database", "aws-iam", "ssh"} {
		if _, ok := models.BrokerableFields(provider); ok {
			t.Errorf("%s can be brokered", provider)
		}
	}
	for provider, want := range map[string]string{"github": "TOKEN", "totp": "TOTP", "couchbase": "username,password"} {
		fields, ok := models.BrokerableFields(provider)
		if !ok || strings.Join(fields, ",") != want {
			t.Errorf("%s = %v %v", provider, fields, ok)
		}
	}
}

func TestReferencedSecrets(t *testing.T) {
	credentials := []models.Credential{
		header("A", "X"), header("A", "Y"), header("B", "Z"),
		{DynamicSecretName: "db", DynamicSecretField: "DB_USERNAME"}, {DynamicSecretName: "db", DynamicSecretField: "DB_PASSWORD"},
	}
	if got := strings.Join(models.SecretKeys(credentials), ","); got != "A,B" {
		t.Errorf("secret keys = %s", got)
	}
	if got := strings.Join(models.DynamicSecretNames(credentials), ","); got != "db" {
		t.Errorf("dynamic secrets = %s", got)
	}
}

func TestService_Changes(t *testing.T) {
	svc := models.RestoreService(models.ServiceRecord{ID: "1", Name: "stripe", HostPattern: "api.stripe.com", IsEnabled: true})
	if svc.IsRenamedBy("") || svc.IsRenamedBy("stripe") || !svc.IsRenamedBy("billing") {
		t.Fatal("IsRenamedBy is wrong")
	}
	svc.Rename("billing")
	svc.RouteTo("*.stripe.com")
	svc.Disable()
	if r := svc.Record(); r.Name != "billing" || r.HostPattern != "*.stripe.com" || r.IsEnabled {
		t.Fatalf("record = %+v", r)
	}
}
