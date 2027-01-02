package service

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/domain/platform/resourceauth/store"
	resourceauthtest "github.com/infisical/api/internal/domain/platform/resourceauth/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// prefixCipher "encrypts" by prefixing, so a test can read what was stored.
type prefixCipher struct{}

func (prefixCipher) Encrypt(p []byte) ([]byte, error) { return append([]byte("enc:"), p...), nil }
func (prefixCipher) Decrypt(c []byte) ([]byte, error) {
	if !strings.HasPrefix(string(c), "enc:") {
		return nil, errors.New("not encrypted with this key")
	}
	return c[4:], nil
}

type fakeDataKeys struct{ calls int }

func (k *fakeDataKeys) OrgCipher(context.Context, string) (Cipher, error) {
	k.calls++
	return prefixCipher{}, nil
}

type fakeAwsSts struct {
	account, arn string
	err          error
	calls        int
}

func (f *fakeAwsSts) GetCallerIdentity(context.Context, awssts.SignedRequest, models.LoginContext) (string, string, error) {
	f.calls++
	return f.account, f.arn, f.err
}

type fakeGcpTokens struct {
	caller   models.GcpCaller
	err      error
	authType models.GcpAuthType
	audience string
	calls    int
}

func (f *fakeGcpTokens) Verify(_ context.Context, authType models.GcpAuthType, _, audience string, _ models.LoginContext) (models.GcpCaller, error) {
	f.calls++
	f.authType, f.audience = authType, audience
	return f.caller, f.err
}

type fakeKubernetes struct {
	hostErr      error
	reachableErr error
	reviewed     models.ReviewedServiceAccount
	reviewErr    error

	hostsChecked []string
	directHosts  []string
	probes       []kubernetes.ReachabilityCheck
	reviews      []kubernetes.TokenReview
}

func (f *fakeKubernetes) AssertHostAllowed(_ context.Context, host string) error {
	f.hostsChecked = append(f.hostsChecked, host)
	return f.hostErr
}

func (f *fakeKubernetes) DirectExecutor(host, _ string, _ bool) kubernetes.Target {
	f.directHosts = append(f.directHosts, host)
	return kubernetes.Target{Name: host}
}

func (f *fakeKubernetes) ValidateReachable(_ context.Context, check kubernetes.ReachabilityCheck) error {
	f.probes = append(f.probes, check)
	return f.reachableErr
}

func (f *fakeKubernetes) ReviewServiceAccountToken(_ context.Context, review kubernetes.TokenReview) (models.ReviewedServiceAccount, error) {
	f.reviews = append(f.reviews, review)
	return f.reviewed, f.reviewErr
}

type harness struct {
	svc  *Service
	fake *resourceauthtest.FakeStores
	keys *fakeDataKeys
	aws  *fakeAwsSts
	gcp  *fakeGcpTokens
	k8s  *fakeKubernetes
}

func newHarness() *harness {
	h := &harness{
		fake: resourceauthtest.NewFakeStores(), keys: &fakeDataKeys{}, aws: &fakeAwsSts{}, gcp: &fakeGcpTokens{}, k8s: &fakeKubernetes{},
	}
	h.svc = New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{
		Tx:               pgtx.NewInMemoryRunner(Stores{Bindings: h.fake.Bindings(), EnrollmentTokens: h.fake.EnrollmentTokens()}, h.fake.Snapshot),
		Bindings:         h.fake.Bindings(),
		EnrollmentTokens: h.fake.EnrollmentTokens(),
		IdentityNames:    h.fake.IdentityNames(),
		OrgDataKeys:      h.keys,
		AwsSts:           h.aws,
		GcpTokens:        h.gcp,
		Kubernetes:       h.k8s,
		AuthSecret:       testSecret,
	})
	return h
}

const (
	testOrgID     = "org-1"
	testGatewayID = "7b0f5c1e-0d1b-4c55-9d6f-0d4f3a1d2c11"
)

func newResource() models.ResourceRef {
	return models.ResourceRef{Type: models.ResourceGateway, ID: "3f0a6c2e-1c1b-4a55-8d6f-0d4f3a1d2c10"}
}

func ptr(s string) *string { return &s }

func kubernetesInput(host string, ca, reviewer *string) SetMethodInput {
	return SetMethodInput{Method: models.MethodKubernetes, Kubernetes: &KubernetesInput{
		KubernetesDestinationInput: KubernetesDestinationInput{
			KubernetesHost: host, CaCertificate: ca, TokenReviewerJwt: reviewer, VerifyTLSCertificate: true,
		},
		AllowedNamespaces: "infisical", AllowedNames: "gateway",
	}}
}

func (h *harness) set(t *testing.T, resource models.ResourceRef, in SetMethodInput) *AuthMethodView {
	t.Helper()
	view, err := h.svc.SetMethod(t.Context(), SetMethodParams{Resource: resource, OrgID: testOrgID, AuthMethod: in})
	if err != nil {
		t.Fatalf("SetMethod: %v", err)
	}
	return view
}

func assertBadRequest(t *testing.T, err error, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Name != "BadRequest" || e.Message != message {
		t.Fatalf("want BadRequest %q, got %v", message, err)
	}
}

func TestGetView_NothingConfigured(t *testing.T) {
	h := newHarness()
	view, err := h.svc.GetView(t.Context(), newResource(), testOrgID, "", pgtx.Replica)
	if err != nil || view != nil {
		t.Fatalf("want nil view, got %+v, %v", view, err)
	}
}

func TestGetView_LegacyIdentityOverridesTheBinding(t *testing.T) {
	h := newHarness()
	binding := h.fake.AddBinding(models.ResourceGateway, models.MethodToken, models.MethodConfig{})
	h.fake.AddIdentity("5a0f5c1e-0d1b-4c55-9d6f-0d4f3a1d2c21", "ci-runner")

	view, err := h.svc.GetView(t.Context(), binding.Resource(), testOrgID, "5a0f5c1e-0d1b-4c55-9d6f-0d4f3a1d2c21", pgtx.Replica)
	if err != nil {
		t.Fatalf("GetView: %v", err)
	}
	if view.Method != models.MethodIdentity || view.Identity.IdentityID != "5a0f5c1e-0d1b-4c55-9d6f-0d4f3a1d2c21" || *view.Identity.IdentityName != "ci-runner" {
		t.Fatalf("unexpected view %+v", view)
	}

	view, err = h.svc.GetView(t.Context(), binding.Resource(), testOrgID, "5a0f5c1e-0d1b-4c55-9d6f-0d4f3a1d2c22", pgtx.Replica)
	if err != nil || view.Identity.IdentityName != nil {
		t.Fatalf("a deleted identity should have a nil name, got %+v, %v", view, err)
	}
}

func TestSetMethod_CreatesTheBindingOnFirstSave(t *testing.T) {
	h := newHarness()
	resource := newResource()
	view := h.set(t, resource, SetMethodInput{Method: models.MethodAws, Aws: &AwsInput{AllowedAccountIDs: "123456789012"}})
	if view.Method != models.MethodAws || view.Aws.AllowedAccountIDs != "123456789012" || view.Aws.ID == "" {
		t.Fatalf("unexpected view %+v", view.Aws)
	}
	method, err := h.svc.FindMethod(t.Context(), resource)
	if err != nil || method != models.MethodAws {
		t.Fatalf("FindMethod = %q, %v", method, err)
	}
}

func TestSetMethod_SwitchesMethodAndDropsTheOldConfig(t *testing.T) {
	h := newHarness()
	resource := newResource()
	h.set(t, resource, SetMethodInput{Method: models.MethodAws, Aws: &AwsInput{AllowedAccountIDs: "123456789012"}})
	view := h.set(t, resource, SetMethodInput{Method: models.MethodGcp, Gcp: &GcpInput{Type: models.GcpAuthIam, AllowedServiceAccounts: "sa@p.iam.gserviceaccount.com"}})
	if view.Method != models.MethodGcp || view.Aws != nil || view.Gcp.Type != models.GcpAuthIam {
		t.Fatalf("unexpected view %+v", view)
	}
	binding, _ := h.fake.Bindings().FindByResource(t.Context(), resource, pgtx.Primary)
	if binding.Config().Aws != nil {
		t.Fatal("the AWS config should be gone after switching to GCP")
	}
}

func TestSetMethod_LeavingTokenDropsPendingEnrollmentTokens(t *testing.T) {
	h := newHarness()
	binding := h.fake.AddBinding(models.ResourceGateway, models.MethodToken, models.MethodConfig{})
	if _, err := h.svc.MintEnrollmentToken(t.Context(), binding.Resource(), testOrgID); err != nil {
		t.Fatalf("MintEnrollmentToken: %v", err)
	}
	h.set(t, binding.Resource(), SetMethodInput{Method: models.MethodAws, Aws: &AwsInput{AllowedAccountIDs: "123456789012"}})
	if tokens := h.fake.Tokens(); len(tokens) != 0 {
		t.Fatalf("want no pending tokens, got %d", len(tokens))
	}
}

func TestSetMethod_RefusesALegacyIdentityResource(t *testing.T) {
	h := newHarness()
	resource := models.ResourceRef{Type: models.ResourceKmip, ID: newResource().ID}
	_, err := h.svc.SetMethod(t.Context(), SetMethodParams{
		Resource: resource, OrgID: testOrgID, LegacyIdentityID: "5a0f5c1e-0d1b-4c55-9d6f-0d4f3a1d2c21", AuthMethod: SetMethodInput{Method: models.MethodToken},
	})
	assertBadRequest(t, err, "This kmip server is using legacy machine identity auth. Create a new kmip server with the desired auth method instead of migrating this one.")
	if binding, _ := h.fake.Bindings().FindByResource(t.Context(), resource, pgtx.Primary); binding != nil {
		t.Fatal("a refused save must not create a binding")
	}
}

func TestSetMethod_KubernetesEncryptsSecretsAndHidesTheReviewer(t *testing.T) {
	h := newHarness()
	resource := newResource()
	view := h.set(t, resource, kubernetesInput("https://k8s.example.com", ptr("CA-PEM"), ptr("reviewer-jwt")))

	if view.Kubernetes.CaCertificate != "CA-PEM" || !view.Kubernetes.HasTokenReviewerJwt || view.Kubernetes.TokenReviewMode != models.TokenReviewModeAPI {
		t.Fatalf("unexpected view %+v", view.Kubernetes)
	}
	binding, _ := h.fake.Bindings().FindByResource(t.Context(), resource, pgtx.Primary)
	rec := binding.Config().Kubernetes.Record()
	if string(rec.EncryptedKubernetesCaCertificate) != "enc:CA-PEM" || string(rec.EncryptedKubernetesTokenReviewerJwt) != "enc:reviewer-jwt" {
		t.Fatalf("secrets were not stored encrypted: %q %q", rec.EncryptedKubernetesCaCertificate, rec.EncryptedKubernetesTokenReviewerJwt)
	}
	if len(h.k8s.hostsChecked) != 1 || len(h.k8s.probes) != 1 || h.k8s.probes[0].TokenReviewerJwt != "reviewer-jwt" {
		t.Fatalf("the destination should be probed once with the reviewer, got %+v", h.k8s.probes)
	}
}

func TestSetMethod_KubernetesKeepsOmittedSecretsForTheSameDestination(t *testing.T) {
	h := newHarness()
	resource := newResource()
	h.set(t, resource, kubernetesInput("https://k8s.example.com", ptr("CA-PEM"), ptr("reviewer-jwt")))

	view := h.set(t, resource, kubernetesInput("https://k8s.example.com", nil, nil))
	if view.Kubernetes.CaCertificate != "CA-PEM" || !view.Kubernetes.HasTokenReviewerJwt {
		t.Fatalf("omitted secrets should be kept, got %+v", view.Kubernetes)
	}
	if probe := h.k8s.probes[1]; probe.TokenReviewerJwt != "reviewer-jwt" {
		t.Fatalf("the probe should use the stored reviewer, got %q", probe.TokenReviewerJwt)
	}
}

func TestSetMethod_KubernetesDropsTheReviewerWhenTheDestinationMoves(t *testing.T) {
	h := newHarness()
	resource := newResource()
	h.set(t, resource, kubernetesInput("https://k8s.example.com", ptr("CA-PEM"), ptr("reviewer-jwt")))

	view := h.set(t, resource, kubernetesInput("https://other.example.com", nil, nil))
	if view.Kubernetes.HasTokenReviewerJwt {
		t.Fatal("the stored reviewer must not follow the config to a new host")
	}
	if view.Kubernetes.CaCertificate != "CA-PEM" {
		t.Fatalf("the CA is public and should carry over, got %q", view.Kubernetes.CaCertificate)
	}
	if probe := h.k8s.probes[1]; probe.TokenReviewerJwt != "" {
		t.Fatalf("the stored reviewer must not be sent to the new host, got %q", probe.TokenReviewerJwt)
	}
}

func TestSetMethod_KubernetesEmptySecretClearsIt(t *testing.T) {
	h := newHarness()
	resource := newResource()
	h.set(t, resource, kubernetesInput("https://k8s.example.com", ptr("CA-PEM"), ptr("reviewer-jwt")))
	view := h.set(t, resource, kubernetesInput("https://k8s.example.com", ptr(""), ptr("")))
	if view.Kubernetes.CaCertificate != "" || view.Kubernetes.HasTokenReviewerJwt {
		t.Fatalf("empty secrets should clear the stored ones, got %+v", view.Kubernetes)
	}
}

func TestSetMethod_KubernetesFailedProbeLeavesTheBindingUnchanged(t *testing.T) {
	h := newHarness()
	resource := newResource()
	h.set(t, resource, SetMethodInput{Method: models.MethodAws, Aws: &AwsInput{AllowedAccountIDs: "123456789012"}})
	h.k8s.reachableErr = errutil.BadRequest("Kubernetes API server at https://k8s.example.com returned 503. Verify the host is correct and healthy.")

	_, err := h.svc.SetMethod(t.Context(), SetMethodParams{Resource: resource, OrgID: testOrgID, AuthMethod: kubernetesInput("https://k8s.example.com", nil, nil)})
	assertBadRequest(t, err, "Kubernetes API server at https://k8s.example.com returned 503. Verify the host is correct and healthy.")
	if method, _ := h.svc.FindMethod(t.Context(), resource); method != models.MethodAws {
		t.Fatalf("method changed to %q despite the failed probe", method)
	}
}

func TestSetMethod_KubernetesRefusesAPrivateHostBeforeProbing(t *testing.T) {
	h := newHarness()
	h.k8s.hostErr = errutil.BadRequest("not allowed")
	_, err := h.svc.SetMethod(t.Context(), SetMethodParams{Resource: newResource(), OrgID: testOrgID, AuthMethod: kubernetesInput("https://10.0.0.1", nil, nil)})
	assertBadRequest(t, err, "not allowed")
	if len(h.k8s.probes) != 0 {
		t.Fatal("a refused host must not be probed")
	}
}

func TestSetMethod_KubernetesProxiedNeedsAResolver(t *testing.T) {
	h := newHarness()
	in := kubernetesInput("", nil, nil)
	in.Kubernetes.TokenReviewMode = models.TokenReviewModeGateway
	in.Kubernetes.GatewayV2ID = testGatewayID

	_, err := h.svc.SetMethod(t.Context(), SetMethodParams{Resource: newResource(), OrgID: testOrgID, AuthMethod: in})
	assertBadRequest(t, err, unreachableProxyMessage)

	var got KubernetesProxyRequest
	resolver := func(_ context.Context, request KubernetesProxyRequest) (kubernetes.Target, error) {
		got = request
		return kubernetes.Target{Name: "the gateway"}, nil
	}
	view, err := h.svc.SetMethod(t.Context(), SetMethodParams{Resource: newResource(), OrgID: testOrgID, AuthMethod: in, ProxyResolver: resolver})
	if err != nil {
		t.Fatalf("SetMethod: %v", err)
	}
	if got.GatewayV2ID != testGatewayID || got.KubernetesHost != "" || got.OrgID != testOrgID {
		t.Fatalf("unexpected proxy request %+v", got)
	}
	if len(h.k8s.hostsChecked) != 0 {
		t.Fatal("a proxied host is not dialed from Infisical and must not be host-checked")
	}
	if !h.k8s.probes[0].IsGatewayReviewer || view.Kubernetes.GatewayID != testGatewayID || view.Kubernetes.KubernetesHost != "" {
		t.Fatalf("unexpected probe/view %+v %+v", h.k8s.probes[0], view.Kubernetes)
	}

	proxy, err := h.svc.FindKubernetesProxyOf(t.Context(), newResource())
	if err != nil || proxy == nil || proxy.GatewayV2ID != testGatewayID || proxy.TokenReviewMode != models.TokenReviewModeGateway {
		t.Fatalf("FindKubernetesProxyOf = %+v, %v", proxy, err)
	}
	reviewers, err := h.svc.ListKubernetesReviewers(t.Context(), store.KubernetesReviewer{GatewayID: testGatewayID})
	if err != nil || len(reviewers) != 1 || reviewers[0] != newResource() {
		t.Fatalf("ListKubernetesReviewers = %+v, %v", reviewers, err)
	}
}

func TestSetMethod_KubernetesDirectNeedsAHost(t *testing.T) {
	h := newHarness()
	_, err := h.svc.SetMethod(t.Context(), SetMethodParams{Resource: newResource(), OrgID: testOrgID, AuthMethod: kubernetesInput("", nil, nil)})
	assertBadRequest(t, err, "A Kubernetes host is required unless the review runs via a gateway.")
}

func TestCanRevoke(t *testing.T) {
	h := newHarness()
	tokenBound := h.fake.AddBinding(models.ResourceGateway, models.MethodToken, models.MethodConfig{})
	awsBound := h.fake.AddBinding(models.ResourceRelay, models.MethodAws, models.MethodConfig{Aws: models.NewAwsConfig("", "123456789012")})

	check := func(name string, resource models.ResourceRef, tokenVersion int, legacyIdentityID string, want bool) {
		t.Helper()
		got, err := h.svc.CanRevoke(t.Context(), resource, tokenVersion, legacyIdentityID)
		if err != nil || got != want {
			t.Fatalf("%s: CanRevoke = %v, %v; want %v", name, got, err, want)
		}
	}
	check("legacy identity", tokenBound.Resource(), 3, "5a0f5c1e-0d1b-4c55-9d6f-0d4f3a1d2c21", false)
	check("live JWT", awsBound.Resource(), 1, "", true)
	check("never enrolled, no token", tokenBound.Resource(), 0, "", false)
	check("unbound", newResource(), 0, "", false)
	check("aws never enrolled", awsBound.Resource(), 0, "", false)

	if _, err := h.svc.MintEnrollmentToken(t.Context(), tokenBound.Resource(), testOrgID); err != nil {
		t.Fatalf("MintEnrollmentToken: %v", err)
	}
	check("pending enrollment token", tokenBound.Resource(), 0, "", true)
}

func TestEncryptKubernetesSecrets_NothingToEncryptSkipsKms(t *testing.T) {
	h := newHarness()
	secrets, err := h.svc.EncryptKubernetesSecrets(t.Context(), testOrgID, nil, nil)
	if err != nil || !secrets.CaCertificate.Keep || !secrets.TokenReviewerJwt.Keep || h.keys.calls != 0 {
		t.Fatalf("unexpected %+v, %v, kms calls %d", secrets, err, h.keys.calls)
	}
}
