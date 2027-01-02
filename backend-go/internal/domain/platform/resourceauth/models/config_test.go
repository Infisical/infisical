package models

import (
	"errors"
	"testing"
	"time"
)

var testLogin = LoginContext{ResourceID: "res-1", OrgID: "org-1", ResourceName: "edge"}

func wantRefusal(t *testing.T, err error, reason LoginFailureReason) *LoginRefusalError {
	t.Helper()
	var refusal *LoginRefusalError
	if !errors.As(err, &refusal) || refusal.Reason != reason {
		t.Fatalf("want refusal %s, got %v", reason, err)
	}
	if refusal.Details["resourceId"] != "res-1" || refusal.Details["orgId"] != "org-1" || refusal.Details["resourceName"] != "edge" {
		t.Fatalf("refusal lacks the login context: %+v", refusal.Details)
	}
	return refusal
}

func TestAwsConfig_AssertCallerAllowed(t *testing.T) {
	const arn = "arn:aws:sts::123456789012:assumed-role/gateway-role/i-0abc"
	cases := []struct {
		name         string
		arns, accts  string
		account, arn string
		want         LoginFailureReason
	}{
		{"no allowlist", "", "  ", "123456789012", arn, ReasonNoAllowlistConfigured},
		{"account allowed", "", "111111111111, 123456789012", "123456789012", arn, ""},
		{"account refused", "", "111111111111", "123456789012", arn, ReasonAwsAccountIDNotAllowed},
		{"assumed role matches its session-less form", "arn:aws:sts::123456789012:assumed-role/gateway-role", "", "123456789012", arn, ""},
		{"assumed role matches its IAM role", "arn:aws:iam::123456789012:role/gateway-role", "", "123456789012", arn, ""},
		{"wildcard", "arn:aws:iam::123456789012:role/gateway-*", "", "123456789012", arn, ""},
		{"wildcard is not a regex", "arn:aws:iam::123456789012:role/gateway.role", "", "123456789012", "arn:aws:iam::123456789012:role/gatewayXrole", ReasonAwsPrincipalArnNotAllowed},
		{"arn refused", "arn:aws:iam::123456789012:role/other", "", "123456789012", arn, ReasonAwsPrincipalArnNotAllowed},
		{"account checked before arn", "arn:aws:iam::123456789012:role/other", "111111111111", "123456789012", arn, ReasonAwsAccountIDNotAllowed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := NewAwsConfig(tc.arns, tc.accts).AssertCallerAllowed(tc.account, tc.arn, testLogin)
			if tc.want == "" {
				if err != nil {
					t.Fatalf("want allowed, got %v", err)
				}
				return
			}
			wantRefusal(t, err, tc.want)
		})
	}
}

func TestAwsConfig_RefusalNamesTheFormattedArn(t *testing.T) {
	err := NewAwsConfig("arn:aws:iam::123456789012:role/other", "").
		AssertCallerAllowed("123456789012", "arn:aws:sts::123456789012:assumed-role/path/gateway-role/i-0abc", testLogin)
	refusal := wantRefusal(t, err, ReasonAwsPrincipalArnNotAllowed)
	if refusal.Message != "Access denied: AWS principal ARN not allowed. [principal-arn=arn:aws:sts::123456789012:assumed-role/path]" &&
		refusal.Details["principalArn"] == nil {
		t.Fatalf("unexpected refusal %+v", refusal)
	}
}

func TestFormatPrincipalArn(t *testing.T) {
	cases := []struct {
		arn       string
		asIamRole bool
		want      string
	}{
		{"arn:aws:sts::123456789012:assumed-role/role-name/session", false, "arn:aws:sts::123456789012:assumed-role/role-name"},
		{"arn:aws:sts::123456789012:assumed-role/role-name/session", true, "arn:aws:iam::123456789012:role/role-name"},
		{"arn:aws:iam::123456789012:user/path/to/alice", false, "arn:aws:iam::123456789012:user/alice"},
		{"arn:aws-us-gov:iam::123456789012:role/r", false, "arn:aws-us-gov:iam::123456789012:role/r"},
	}
	for _, tc := range cases {
		got, err := FormatPrincipalArn(tc.arn, tc.asIamRole)
		if err != nil || got != tc.want {
			t.Errorf("FormatPrincipalArn(%q, %v) = %q, %v; want %q", tc.arn, tc.asIamRole, got, err, tc.want)
		}
	}
	for _, bad := range []string{"not-an-arn", "arn:aws:s3:::bucket/key", "arn:aws:iam::123456789012:root", "arn:aws:iam::123456789012:group/admins"} {
		if _, err := FormatPrincipalArn(bad, false); err == nil {
			t.Errorf("FormatPrincipalArn(%q) should fail", bad)
		}
	}
}

func TestGcpConfig_AssertCallerAllowed(t *testing.T) {
	gce := GcpCaller{Email: "sa@prod.iam.gserviceaccount.com", HasComputeEngine: true, ProjectID: "prod", Zone: "us-east1-b"}
	noInstance := GcpCaller{Email: "sa@prod.iam.gserviceaccount.com"}
	cases := []struct {
		name                  string
		authType              GcpAuthType
		accounts, proj, zones string
		caller                GcpCaller
		want                  LoginFailureReason
	}{
		{"no allowlist", GcpAuthGce, "", "", "", gce, ReasonNoAllowlistConfigured},
		{"zone only", GcpAuthGce, "", "", "us-east1-b", gce, ReasonNoAllowlistConfigured},
		{"service account allowed", GcpAuthIam, "other@x.com, sa@prod.iam.gserviceaccount.com", "", "", noInstance, ""},
		{"service account refused", GcpAuthIam, "other@x.com", "", "", noInstance, ReasonServiceAccountNotAllowed},
		{"project allowed", GcpAuthGce, "", "prod", "", gce, ""},
		{"project refused", GcpAuthGce, "", "staging", "", gce, ReasonProjectNotAllowed},
		{"zone refused", GcpAuthGce, "", "prod", "europe-west1-a", gce, ReasonZoneNotAllowed},
		{"project needs instance details", GcpAuthGce, "", "prod", "", noInstance, ReasonComputeEngineDetailsMissing},
		{"iam token cannot prove a project", GcpAuthIam, "sa@prod.iam.gserviceaccount.com", "prod", "", gce, ReasonComputeEngineDetailsMissing},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			config, err := NewGcpConfig(tc.authType, tc.accounts, tc.proj, tc.zones)
			if err != nil {
				t.Fatalf("NewGcpConfig: %v", err)
			}
			err = config.AssertCallerAllowed(tc.caller, testLogin)
			if tc.want == "" {
				if err != nil {
					t.Fatalf("want allowed, got %v", err)
				}
				return
			}
			wantRefusal(t, err, tc.want)
		})
	}
}

func TestGcpConfig_ZoneOnlyMessage(t *testing.T) {
	config, _ := NewGcpConfig(GcpAuthGce, "", "", "us-east1-b")
	refusal := wantRefusal(t, config.AssertCallerAllowed(GcpCaller{}, testLogin), ReasonNoAllowlistConfigured)
	if refusal.Message != "Access denied: GCP auth method restricts only by zone, which any GCP customer can match. Add an allowed service account or project." {
		t.Fatalf("unexpected message %q", refusal.Message)
	}
}

func TestNewGcpConfig_UnknownType(t *testing.T) {
	if _, err := NewGcpConfig("oidc", "", "", ""); err == nil {
		t.Fatal("an unknown GCP auth type should be refused")
	}
}

func kubernetesConfig(t *testing.T, rec *KubernetesConfigRecord) *KubernetesConfig {
	t.Helper()
	if rec.TokenReviewMode == "" {
		rec.TokenReviewMode = TokenReviewModeAPI
	}
	config, err := NewKubernetesConfig(rec)
	if err != nil {
		t.Fatalf("NewKubernetesConfig: %v", err)
	}
	return config
}

func TestKubernetesConfig_AssertServiceAccountAllowed(t *testing.T) {
	reviewed := ReviewedServiceAccount{Namespace: "infisical-prod", ServiceAccountName: "gateway", Audiences: []string{"infisical"}}
	cases := []struct {
		name                        string
		namespaces, names, audience string
		want                        LoginFailureReason
	}{
		{"no allowlist", " ", "", "", ReasonNoAllowlistConfigured},
		{"namespace allowed", "default, infisical-prod", "", "", ""},
		{"namespace wildcard", "infisical-*", "", "", ""},
		{"namespace refused", "default", "", "", ReasonNamespaceNotAllowed},
		{"name only", "", "gateway", "", ""},
		{"name refused", "infisical-prod", "relay", "", ReasonNameNotAllowed},
		{"namespace checked before name", "default", "relay", "", ReasonNamespaceNotAllowed},
		{"audience allowed", "infisical-prod", "", "infisical", ""},
		{"audience refused", "infisical-prod", "", "vault", ReasonAudienceNotAllowed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			config := kubernetesConfig(t, &KubernetesConfigRecord{AllowedNamespaces: tc.namespaces, AllowedNames: tc.names, AllowedAudience: tc.audience})
			err := config.AssertServiceAccountAllowed(reviewed, testLogin)
			if tc.want == "" {
				if err != nil {
					t.Fatalf("want allowed, got %v", err)
				}
				return
			}
			wantRefusal(t, err, tc.want)
		})
	}
}

func TestKubernetesConfig_DestinationChangedFrom(t *testing.T) {
	config := kubernetesConfig(t, &KubernetesConfigRecord{KubernetesHost: "https://k8s.example.com", VerifyTLSCertificate: true})
	same := KubernetesDestination{KubernetesHost: "https://k8s.example.com", VerifyTLSCertificate: true}
	ca, otherCa := "CA", "OTHER"

	if config.DestinationChangedFrom(&same, "CA") {
		t.Fatal("an identical destination with an omitted CA is unchanged")
	}
	sameCa := same
	sameCa.CaCertificate = &ca
	if config.DestinationChangedFrom(&sameCa, "CA") {
		t.Fatal("resending the stored CA is unchanged")
	}
	changed := map[string]KubernetesDestination{
		"host":     {KubernetesHost: "https://other.example.com", VerifyTLSCertificate: true},
		"tls":      {KubernetesHost: "https://k8s.example.com"},
		"mode":     {KubernetesHost: "https://k8s.example.com", VerifyTLSCertificate: true, TokenReviewMode: TokenReviewModeGateway},
		"gateway":  {KubernetesHost: "https://k8s.example.com", VerifyTLSCertificate: true, GatewayV2ID: "gw"},
		"pool":     {KubernetesHost: "https://k8s.example.com", VerifyTLSCertificate: true, GatewayPoolID: "pool"},
		"other ca": {KubernetesHost: "https://k8s.example.com", VerifyTLSCertificate: true, CaCertificate: &otherCa},
	}
	for name, next := range changed {
		if !config.DestinationChangedFrom(&next, "CA") {
			t.Errorf("changing the %s should count as a new destination", name)
		}
	}
}

func TestNewKubernetesConfig_UnknownReviewMode(t *testing.T) {
	if _, err := NewKubernetesConfig(&KubernetesConfigRecord{TokenReviewMode: "sidecar"}); err == nil {
		t.Fatal("an unknown review mode should be refused")
	}
}

func TestBinding_ConfigMustMatchTheMethod(t *testing.T) {
	resource := ResourceRef{Type: ResourceGateway, ID: "res-1"}
	now := time.Now()
	if _, err := NewBinding(resource, MethodAws, MethodConfig{}, now); err == nil {
		t.Fatal("an AWS binding without an AWS config should be refused")
	}
	if _, err := NewBinding(resource, MethodToken, MethodConfig{Aws: NewAwsConfig("", "1")}, now); err == nil {
		t.Fatal("a token binding with a config should be refused")
	}
	if _, err := NewBinding(resource, MethodIdentity, MethodConfig{}, now); err == nil {
		t.Fatal("identity is legacy state, never a binding")
	}
	binding, err := NewBinding(resource, MethodToken, MethodConfig{}, now)
	if err != nil {
		t.Fatalf("NewBinding: %v", err)
	}
	if err := binding.ChangeMethod(MethodGcp, MethodConfig{}, now); err == nil || binding.Method() != MethodToken {
		t.Fatalf("a refused change must leave the binding as it was, got %v / %s", err, binding.Method())
	}
	if err := binding.ChangeMethod(MethodAws, MethodConfig{Aws: NewAwsConfig("", "1")}, now); err != nil || binding.Method() != MethodAws {
		t.Fatalf("ChangeMethod: %v", err)
	}
}
