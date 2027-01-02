package handler

import (
	"errors"
	"testing"

	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func assertInvalid(t *testing.T, err error, message string) {
	t.Helper()
	var v *errutil.ValidationError
	if !errors.As(err, &v) {
		t.Fatalf("error = %v, want validation error %q", err, message)
	}
	if got := v.Error(); message != "" && !contains(got, message) {
		t.Fatalf("error = %q, want %q", got, message)
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

func TestParseCreateFieldsOIDC(t *testing.T) {
	fields, err := parseCreateFields(models.MethodOIDC, map[string]any{
		"oidcDiscoveryUrl": " https://issuer.example.com// ", "boundIssuer": "iss", "boundAudiences": "a, b", "extra": "dropped",
	})
	if err != nil {
		t.Fatal(err)
	}
	if fields["oidcDiscoveryUrl"] != "https://issuer.example.com" || fields["boundAudiences"] != "a, b" || fields["extra"] != nil {
		t.Fatalf("fields = %v", fields)
	}
	_, err = parseCreateFields(models.MethodOIDC, map[string]any{"oidcDiscoveryUrl": "https://x/.well-known/openid-configuration", "boundIssuer": "i"})
	assertInvalid(t, err, msgDiscoveryWellKnown)
	_, err = parseCreateFields(models.MethodOIDC, map[string]any{"oidcDiscoveryUrl": "https://x?a=b", "boundIssuer": "i"})
	assertInvalid(t, err, msgDiscoveryQuery)
	_, err = parseCreateFields(models.MethodOIDC, map[string]any{"oidcDiscoveryUrl": "https://x"})
	assertInvalid(t, err, "Required")
}

func TestParseCreateFieldsLDAPRequiresBindPassword(t *testing.T) {
	_, err := parseCreateFields(models.MethodLDAP, map[string]any{"url": "ldap://x", "bindDN": "cn", "bindPass": "", "searchBase": "dc"})
	assertInvalid(t, err, "Bind password is required")
}

func TestParseCreateFieldsKubernetes(t *testing.T) {
	fields, err := parseCreateFields(models.MethodKubernetes, map[string]any{"kubernetesHost": "k8s"})
	if err != nil || fields["tokenReviewMode"] != "api" || fields["allowedAudience"] != "" {
		t.Fatalf("fields = %v %v", fields, err)
	}
	_, err = parseCreateFields(models.MethodKubernetes, map[string]any{"tokenReviewMode": "gateway"})
	assertInvalid(t, err, "")
	_, err = parseCreateFields(models.MethodKubernetes, map[string]any{"kubernetesHost": "k8s", "gatewayId": "not-a-uuid"})
	assertInvalid(t, err, "Invalid uuid")
}

func TestParsePatchFieldsRefusesUnknownKeys(t *testing.T) {
	_, err := parsePatchFields(map[string]any{"url": "ldap://x", "nope": 1})
	assertInvalid(t, err, "Unrecognized key(s) in object: 'nope'")
	patch, err := parsePatchFields(map[string]any{"gatewayId": nil})
	if err != nil || len(patch) != 1 || patch["gatewayId"] != nil {
		t.Fatalf("patch = %v %v", patch, err)
	}
}
