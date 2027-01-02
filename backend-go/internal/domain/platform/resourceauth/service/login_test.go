package service

import (
	"errors"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func target(resource models.ResourceRef) LoginTarget {
	return LoginTarget{Resource: resource, OrgID: testOrgID, ResourceName: "edge-gateway"}
}

func assertRefused(t *testing.T, err error, reason models.LoginFailureReason, message string) *models.LoginRefusalError {
	t.Helper()
	var refusal *models.LoginRefusalError
	if !errors.As(err, &refusal) {
		t.Fatalf("want a login refusal, got %v", err)
	}
	if refusal.Reason != reason || refusal.Message != message {
		t.Fatalf("want %s %q, got %s %q", reason, message, refusal.Reason, refusal.Message)
	}
	if refusal.Details["orgId"] != testOrgID || refusal.Details["resourceName"] != "edge-gateway" || refusal.Details["reasonCode"] != string(reason) {
		t.Fatalf("refusal details lack the login context: %+v", refusal.Details)
	}
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != 401 {
		t.Fatalf("a refusal should answer 401, got %+v", e)
	}
	return refusal
}

func TestVerifyAws_ReturnsTheCaller(t *testing.T) {
	h := newHarness()
	resource := newResource()
	view := h.set(t, resource, SetMethodInput{Method: models.MethodAws, Aws: &AwsInput{AllowedAccountIDs: "123456789012"}})
	h.aws.account, h.aws.arn = "123456789012", "arn:aws:sts::123456789012:assumed-role/gateway/i-0abc"

	login, err := h.svc.VerifyAws(t.Context(), target(resource), awssts.SignedRequest{})
	if err != nil {
		t.Fatalf("VerifyAws: %v", err)
	}
	if login.ConfigID != view.Aws.ID || login.AccountID != "123456789012" || login.PrincipalArn != h.aws.arn {
		t.Fatalf("unexpected login %+v", login)
	}
}

func TestVerifyAws_Refusals(t *testing.T) {
	h := newHarness()
	resource := newResource()

	_, err := h.svc.VerifyAws(t.Context(), target(resource), awssts.SignedRequest{})
	assertRefused(t, err, models.ReasonMethodMismatch, "Gateway is not configured for AWS authentication")

	h.set(t, resource, SetMethodInput{Method: models.MethodToken})
	_, err = h.svc.VerifyAws(t.Context(), target(resource), awssts.SignedRequest{})
	assertRefused(t, err, models.ReasonMethodMismatch, "Gateway is not configured for AWS authentication")
	if h.aws.calls != 0 {
		t.Fatal("STS must not be called for a resource that does not use AWS auth")
	}

	h.set(t, resource, SetMethodInput{Method: models.MethodAws, Aws: &AwsInput{AllowedAccountIDs: "123456789012"}})
	h.aws.account, h.aws.arn = "999999999999", "arn:aws:iam::999999999999:user/mallory"
	_, err = h.svc.VerifyAws(t.Context(), target(resource), awssts.SignedRequest{})
	refusal := assertRefused(t, err, models.ReasonAwsAccountIDNotAllowed, "Access denied: AWS account ID not allowed.")
	if refusal.Details["accountId"] != "999999999999" {
		t.Fatalf("the refusal should name the presented account: %+v", refusal.Details)
	}

	h.aws.err = models.RefuseLogin(models.ReasonAwsStsRequestFailed, "STS verification failed", target(resource).context(), nil)
	_, err = h.svc.VerifyAws(t.Context(), target(resource), awssts.SignedRequest{})
	assertRefused(t, err, models.ReasonAwsStsRequestFailed, "STS verification failed")
}

func TestVerifyGcp_VerifiesAgainstTheResourceIDAsAudience(t *testing.T) {
	h := newHarness()
	resource := newResource()
	h.set(t, resource, SetMethodInput{Method: models.MethodGcp, Gcp: &GcpInput{Type: models.GcpAuthGce, AllowedProjects: "prod"}})
	h.gcp.caller = models.GcpCaller{Email: "sa@prod.iam.gserviceaccount.com", HasComputeEngine: true, ProjectID: "prod", Zone: "us-east1-b"}

	login, err := h.svc.VerifyGcp(t.Context(), target(resource), "jwt")
	if err != nil {
		t.Fatalf("VerifyGcp: %v", err)
	}
	if h.gcp.audience != resource.ID || h.gcp.authType != models.GcpAuthGce {
		t.Fatalf("verified with audience %q type %q", h.gcp.audience, h.gcp.authType)
	}
	if login.ServiceAccountEmail != h.gcp.caller.Email || login.ProjectID != "prod" || login.Zone != "us-east1-b" {
		t.Fatalf("unexpected login %+v", login)
	}

	h.gcp.caller.ProjectID = "staging"
	_, err = h.svc.VerifyGcp(t.Context(), target(resource), "jwt")
	assertRefused(t, err, models.ReasonProjectNotAllowed, "Access denied: GCP project not allowed. [project=staging]")
}

func TestVerifyGcp_MethodMismatch(t *testing.T) {
	h := newHarness()
	resource := models.ResourceRef{Type: models.ResourceAgentVaultProxy, ID: newResource().ID}
	_, err := h.svc.VerifyGcp(t.Context(), target(resource), "jwt")
	assertRefused(t, err, models.ReasonMethodMismatch, "Agent Vault proxy is not configured for GCP authentication")
	if h.gcp.calls != 0 {
		t.Fatal("Google must not be called for a resource that does not use GCP auth")
	}
}

func TestVerifyKubernetes_ReviewsWithTheStoredReviewer(t *testing.T) {
	h := newHarness()
	resource := newResource()
	in := kubernetesInput("https://k8s.example.com", ptr("CA-PEM"), ptr("reviewer-jwt"))
	in.Kubernetes.AllowedAudience = "infisical"
	h.set(t, resource, in)
	h.k8s.reviewed = models.ReviewedServiceAccount{Namespace: "infisical", ServiceAccountName: "gateway", Audiences: []string{"infisical"}}

	login, err := h.svc.VerifyKubernetes(t.Context(), target(resource), "sa-jwt", nil)
	if err != nil {
		t.Fatalf("VerifyKubernetes: %v", err)
	}
	if login.Namespace != "infisical" || login.ServiceAccountName != "gateway" || login.ConfigID == "" {
		t.Fatalf("unexpected login %+v", login)
	}
	review := h.k8s.reviews[0]
	if review.Jwt != "sa-jwt" || review.TokenReviewerJwt != "reviewer-jwt" || review.AllowedAudience != "infisical" || review.IsGatewayReviewer {
		t.Fatalf("unexpected review %+v", review)
	}

	h.k8s.reviewed.Namespace = "default"
	_, err = h.svc.VerifyKubernetes(t.Context(), target(resource), "sa-jwt", nil)
	refusal := assertRefused(t, err, models.ReasonNamespaceNotAllowed, "Access denied: Kubernetes namespace 'default' is not allowed.")
	if refusal.Details["namespace"] != "default" || refusal.Details["serviceAccountName"] != "gateway" {
		t.Fatalf("the refusal should name the service account: %+v", refusal.Details)
	}
}

func TestVerifyKubernetes_ProxiedWithoutAResolverIsRefused(t *testing.T) {
	h := newHarness()
	resource := newResource()
	in := kubernetesInput("", nil, nil)
	in.Kubernetes.TokenReviewMode = models.TokenReviewModeGateway
	in.Kubernetes.GatewayV2ID = testGatewayID
	secrets, _ := h.svc.EncryptKubernetesSecrets(t.Context(), testOrgID, nil, nil)
	config, err := buildConfig(&BindInput{SetMethodInput: in, KubernetesSecrets: secrets}, models.MethodConfig{})
	if err != nil {
		t.Fatal(err)
	}
	binding, err := models.NewBinding(resource, models.MethodKubernetes, config, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if err := h.fake.Bindings().Insert(t.Context(), binding); err != nil {
		t.Fatal(err)
	}

	_, err = h.svc.VerifyKubernetes(t.Context(), target(resource), "sa-jwt", nil)
	assertBadRequest(t, err, unreachableProxyMessage)
	if len(h.k8s.reviews) != 0 {
		t.Fatal("no review should be sent without a route to the cluster")
	}
}

func TestVerifyEnrollmentToken(t *testing.T) {
	h := newHarness()
	binding := h.fake.AddBinding(models.ResourceGateway, models.MethodToken, models.MethodConfig{})
	minted, err := h.svc.MintEnrollmentToken(t.Context(), binding.Resource(), testOrgID)
	if err != nil {
		t.Fatalf("MintEnrollmentToken: %v", err)
	}

	_, err = h.svc.VerifyEnrollmentToken(t.Context(), "gwe_unknown", models.ResourceGateway)
	assertBadRequest(t, err, "Invalid enrollment token")

	_, err = h.svc.VerifyEnrollmentToken(t.Context(), minted.Token, models.ResourceRelay)
	assertBadRequest(t, err, "Enrollment token belongs to a gateway, not a relay")

	verified, err := h.svc.VerifyEnrollmentToken(t.Context(), minted.Token, models.ResourceGateway)
	if err != nil || verified.Resource != binding.Resource() {
		t.Fatalf("VerifyEnrollmentToken = %+v, %v", verified, err)
	}
	if len(h.fake.Tokens()) != 1 {
		t.Fatal("verifying must not consume the token")
	}

	tx := h.svc.Within(nil)
	if err := tx.ConsumeEnrollmentToken(t.Context(), verified.EnrollmentTokenID); err != nil {
		t.Fatalf("ConsumeEnrollmentToken: %v", err)
	}
	assertBadRequest(t, tx.ConsumeEnrollmentToken(t.Context(), verified.EnrollmentTokenID), "Enrollment token has already been used")
	_, err = h.svc.VerifyEnrollmentToken(t.Context(), minted.Token, models.ResourceGateway)
	assertBadRequest(t, err, "Invalid enrollment token")
}

func TestVerifyEnrollmentToken_ExpiredIsDeleted(t *testing.T) {
	h := newHarness()
	binding := h.fake.AddBinding(models.ResourceGateway, models.MethodToken, models.MethodConfig{})
	minted, err := h.svc.MintEnrollmentToken(t.Context(), binding.Resource(), testOrgID)
	if err != nil {
		t.Fatalf("MintEnrollmentToken: %v", err)
	}
	h.svc.now = func() time.Time { return time.Now().Add(models.EnrollmentTokenTTL + time.Minute) }

	_, err = h.svc.VerifyEnrollmentToken(t.Context(), minted.Token, models.ResourceGateway)
	assertBadRequest(t, err, "Enrollment token has expired")
	if len(h.fake.Tokens()) != 0 {
		t.Fatal("an expired token should be deleted")
	}
}

func TestDropPendingTokens(t *testing.T) {
	h := newHarness()
	binding := h.fake.AddBinding(models.ResourceGateway, models.MethodToken, models.MethodConfig{})
	if _, err := h.svc.MintEnrollmentToken(t.Context(), binding.Resource(), testOrgID); err != nil {
		t.Fatalf("MintEnrollmentToken: %v", err)
	}
	if err := h.svc.Within(nil).DropPendingTokens(t.Context(), binding.Resource()); err != nil {
		t.Fatalf("DropPendingTokens: %v", err)
	}
	if len(h.fake.Tokens()) != 0 {
		t.Fatal("pending tokens should be gone")
	}
	if err := h.svc.Within(nil).DropPendingTokens(t.Context(), newResource()); err != nil {
		t.Fatalf("DropPendingTokens on an unbound resource: %v", err)
	}
}
