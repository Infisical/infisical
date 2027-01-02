package models

import (
	"strings"
	"testing"
	"time"
)

func TestIssueEnrollmentToken_StoresOnlyTheHash(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	token, plain, err := IssueEnrollmentToken("org-1", "binding-1", ResourceGateway, now)
	if err != nil {
		t.Fatalf("IssueEnrollmentToken: %v", err)
	}
	rec := token.Record()
	if !strings.HasPrefix(plain, "gwe_") || len(plain) != len("gwe_")+43 {
		t.Fatalf("plain token %q, want gwe_ + 32 random bytes in base64url", plain)
	}
	if rec.TokenHash != HashEnrollmentToken(plain) || len(rec.TokenHash) != 64 || strings.Contains(rec.TokenHash, plain) {
		t.Fatalf("token hash %q is not the sha256 of the plain token", rec.TokenHash)
	}
	if rec.TTL != 3600 || !rec.ExpiresAt.Equal(now.Add(time.Hour)) || !rec.CreatedAt.Equal(now) || rec.OrgID != "org-1" || rec.BindingID != "binding-1" {
		t.Fatalf("unexpected record %+v", rec)
	}
}

func TestIssueEnrollmentToken_PrefixPerResourceType(t *testing.T) {
	prefixes := map[ResourceType]string{ResourceGateway: "gwe_", ResourceRelay: "gwe_", ResourceKmip: "gwe_", ResourceAgentVaultProxy: "avp_"}
	for resourceType, prefix := range prefixes {
		_, plain, err := IssueEnrollmentToken("org", "binding", resourceType, time.Now())
		if err != nil || !strings.HasPrefix(plain, prefix) {
			t.Errorf("%s token %q (%v), want prefix %s", resourceType, plain, err, prefix)
		}
	}
}

func TestEnrollmentToken_IsExpired(t *testing.T) {
	now := time.Now()
	token, _, _ := IssueEnrollmentToken("org", "binding", ResourceGateway, now)
	if token.IsExpired(now.Add(time.Hour)) {
		t.Fatal("a token is still valid at the instant it expires")
	}
	if !token.IsExpired(now.Add(time.Hour + time.Millisecond)) {
		t.Fatal("a token is expired after its expiry")
	}
}

func TestResourceType_Label(t *testing.T) {
	labels := map[ResourceType]string{ResourceGateway: "Gateway", ResourceRelay: "Relay", ResourceKmip: "KMIP server", ResourceAgentVaultProxy: "Agent Vault proxy"}
	for resourceType, want := range labels {
		if got := resourceType.Label(); got != want {
			t.Errorf("%s label = %q, want %q", resourceType, got, want)
		}
	}
}

func TestBinding_AcceptsEnrollmentTokens(t *testing.T) {
	resource := ResourceRef{Type: ResourceGateway, ID: "gateway-1"}
	aws, _ := NewBinding(resource, MethodAws, MethodConfig{Aws: NewAwsConfig("", "123456789012")}, time.Now())
	token, _ := NewBinding(resource, MethodToken, MethodConfig{}, time.Now())
	var none *Binding
	if none.AcceptsEnrollmentTokens() || aws.AcceptsEnrollmentTokens() {
		t.Fatal("only a token binding accepts enrollment tokens")
	}
	if !token.AcceptsEnrollmentTokens() {
		t.Fatal("a token binding accepts enrollment tokens")
	}
}
