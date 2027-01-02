package handler

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/errutil"
)

var at = time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)

func encode(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestNewAuthMethodView_WireShapes(t *testing.T) {
	name := "ci"
	cases := map[string]struct {
		view *service.AuthMethodView
		want string
	}{
		"token": {&service.AuthMethodView{Method: models.MethodToken}, `{"method":"token","config":{}}`},
		"identity": {&service.AuthMethodView{Method: models.MethodIdentity, Identity: &service.IdentityView{IdentityID: "i1", IdentityName: &name}},
			`{"method":"identity","config":{"identityId":"i1","identityName":"ci"}}`},
		"deleted identity": {&service.AuthMethodView{Method: models.MethodIdentity, Identity: &service.IdentityView{IdentityID: "i1"}},
			`{"method":"identity","config":{"identityId":"i1","identityName":null}}`},
		"aws": {&service.AuthMethodView{Method: models.MethodAws, Aws: &service.AwsView{ID: "c1", AllowedAccountIDs: "123456789012", CreatedAt: at, UpdatedAt: at}},
			`{"method":"aws","config":{"id":"c1","allowedPrincipalArns":"","allowedAccountIds":"123456789012","createdAt":"2026-01-02T03:04:05Z","updatedAt":"2026-01-02T03:04:05Z"}}`},
		"gcp": {&service.AuthMethodView{Method: models.MethodGcp, Gcp: &service.GcpView{ID: "c1", Type: models.GcpAuthIam, AllowedProjects: "prod-1", CreatedAt: at, UpdatedAt: at}},
			`{"method":"gcp","config":{"id":"c1","type":"iam","allowedServiceAccounts":"","allowedProjects":"prod-1","allowedZones":"","createdAt":"2026-01-02T03:04:05Z","updatedAt":"2026-01-02T03:04:05Z"}}`},
		"kubernetes": {&service.AuthMethodView{Method: models.MethodKubernetes, Kubernetes: &service.KubernetesView{
			ID: "c1", KubernetesHost: "https://k8s.example.com", TokenReviewMode: models.TokenReviewModeAPI, GatewayID: "g1",
			AllowedNamespaces: "ns", VerifyTLSCertificate: true, CaCertificate: "CA", HasTokenReviewerJwt: true, CreatedAt: at, UpdatedAt: at,
		}}, `{"method":"kubernetes","config":{"id":"c1","kubernetesHost":"https://k8s.example.com","tokenReviewMode":"api","gatewayId":"g1","gatewayPoolId":null,"allowedNamespaces":"ns","allowedNames":"","allowedAudience":"","verifyTlsCertificate":true,"caCertificate":"CA","hasTokenReviewerJwt":true,"createdAt":"2026-01-02T03:04:05Z","updatedAt":"2026-01-02T03:04:05Z"}}`},
	}
	for name, tc := range cases {
		if got := encode(t, NewAuthMethodView(tc.view)); got != tc.want {
			t.Errorf("%s:\n got %s\nwant %s", name, got, tc.want)
		}
	}
}

func TestAuditMetadata(t *testing.T) {
	resource := models.ResourceRef{Type: models.ResourceKmip, ID: "r1"}
	got := encode(t, AuditMetadata(resource, "kmip-1", &service.AuthMethodView{Method: models.MethodToken}))
	if got != `{"method":"token","methodConfigId":"r1","resourceId":"r1","resourceName":"kmip-1","resourceType":"kmip"}` {
		t.Fatalf("token: %s", got)
	}
	got = encode(t, AuditMetadata(resource, "kmip-1", &service.AuthMethodView{Method: models.MethodGcp, Gcp: &service.GcpView{ID: "c1", Type: models.GcpAuthGce, AllowedZones: "us-east1-b"}}))
	if got != `{"allowedProjects":"","allowedServiceAccounts":"","allowedZones":"us-east1-b","gcpAuthType":"gce","method":"gcp","methodConfigId":"c1","resourceId":"r1","resourceName":"kmip-1","resourceType":"kmip"}` {
		t.Fatalf("gcp: %s", got)
	}
	got = encode(t, AuditMetadata(resource, "kmip-1", &service.AuthMethodView{Method: models.MethodKubernetes, Kubernetes: &service.KubernetesView{ID: "c1", KubernetesHost: "https://k"}}))
	if got != `{"allowedAudience":"","allowedNames":"","allowedNamespaces":"","kubernetesHost":"https://k","method":"kubernetes","methodConfigId":"c1","resourceId":"r1","resourceName":"kmip-1","resourceType":"kmip"}` {
		t.Fatalf("kubernetes: %s", got)
	}
}

func TestLoginRefusalDetails(t *testing.T) {
	refusal := models.RefuseLogin(models.ReasonMethodMismatch, "no", models.LoginContext{ResourceID: "r1", OrgID: "o1", ResourceName: "gw"}, nil)
	details, ok := LoginRefusalDetails(refusal)
	if !ok || string(details) != `{"orgId":"o1","reasonCode":"method_mismatch","resourceId":"r1","resourceName":"gw"}` {
		t.Fatalf("got %s, %v", details, ok)
	}
	if _, ok := LoginRefusalDetails(errors.New("boom")); ok {
		t.Fatal("another error is not a refusal")
	}
}

func wantInvalid(t *testing.T, err error, message string) {
	t.Helper()
	var invalid *errutil.ValidationError
	if !errors.As(err, &invalid) || invalid.Issues[0].Message != message || invalid.Issues[0].Path[0] != "f" {
		t.Fatalf("want validation failure %q, got %v", message, err)
	}
}

func TestNormalizeAwsAllowlists(t *testing.T) {
	if got, err := NormalizeAccountIDs(" 123456789012,999999999999 ", "f"); err != nil || got != "123456789012, 999999999999" {
		t.Fatalf("got %q, %v", got, err)
	}
	_, err := NormalizeAccountIDs("1234", "f")
	wantInvalid(t, err, "Each account ID must be a 12-digit number.")

	got, err := NormalizePrincipalArns("arn:aws:iam::123456789012:role/gw-*,arn:aws-us-gov:sts::123456789012:assumed-role/x", "f")
	if err != nil || got != "arn:aws:iam::123456789012:role/gw-*, arn:aws-us-gov:sts::123456789012:assumed-role/x" {
		t.Fatalf("got %q, %v", got, err)
	}
	if _, err := NormalizePrincipalArns("arn:aws:s3:::bucket", "f"); err == nil {
		t.Fatal("a non-principal ARN should be refused")
	}
}

func TestValidateGcpAndKubernetesAllowlists(t *testing.T) {
	if _, err := ValidateAllowedServiceAccounts("123-compute@developer.gserviceaccount.com, sa@p.iam.gserviceaccount.com", "f"); err != nil {
		t.Fatal(err)
	}
	_, err := ValidateAllowedServiceAccounts("someone@gmail.com", "f")
	wantInvalid(t, err, "Allowed service accounts must be a comma-separated list of GCP service account emails, for example my-sa@my-project.iam.gserviceaccount.com")
	_, err = ValidateAllowedProjects("Prod", "f")
	wantInvalid(t, err, "Allowed projects must be a comma-separated list of GCP project IDs")
	_, err = ValidateAllowedZones("us_east", "f")
	wantInvalid(t, err, "Allowed zones must be a comma-separated list of GCP zone names, for example us-central1-a")
	if _, err := ValidateAllowedNamespaces("infisical-*, default", "f"); err != nil {
		t.Fatal(err)
	}
	_, err = ValidateAllowedNamespaces("my.ns", "f")
	wantInvalid(t, err, `Allowed namespaces must be a comma-separated list of lowercase Kubernetes namespace names, optionally containing "*" wildcards`)
	if _, err := ValidateAllowedNames("gateway.sa", "f"); err != nil {
		t.Fatal(err)
	}
	_, err = ValidateAllowedNames("{a,b}", "f")
	wantInvalid(t, err, `Allowed service account names must be a comma-separated list of lowercase Kubernetes service account names, optionally containing "*" wildcards`)
}

func TestNormalizeKubernetesHost(t *testing.T) {
	for in, want := range map[string]string{
		"k8s.example.com:6443":       "https://k8s.example.com:6443",
		" HTTPS://K8s.Example.com/ ": "https://k8s.example.com", //nolint:gocritic // the padding is the case under test
		"https://10.0.0.1:443":       "https://10.0.0.1",
	} {
		if got, err := NormalizeKubernetesHost(in, "f"); err != nil || got != want {
			t.Errorf("NormalizeKubernetesHost(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for in, message := range map[string]string{
		"HTTP://k8s.example.com":          "Kubernetes host must use https",
		"https://user:pw@k8s.example.com": "Kubernetes host must not include credentials",
		"https://k8s.example.com/api":     "Kubernetes host must be the API server address only, with no path, for example https://my-cluster.example.com:6443",
		"https://k8s.example.com?x=1":     "Kubernetes host must be the API server address only, with no path, for example https://my-cluster.example.com:6443",
		"https://":                        "Kubernetes host must be a valid URL, for example https://my-cluster.example.com:6443",
	} {
		_, err := NormalizeKubernetesHost(in, "f")
		wantInvalid(t, err, message)
	}
}
