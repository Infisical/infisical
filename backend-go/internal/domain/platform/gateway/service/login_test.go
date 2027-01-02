package service

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	gatewaytest "github.com/infisical/api/internal/domain/platform/gateway/testing"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// fakeResourceAuth stands in for Resource Auth: it records what it was asked and answers from
// its fields.
type fakeResourceAuth struct {
	method       resourceauthmodels.MethodType
	refusal      error
	tokenFor     resourceauthmodels.ResourceRef
	consumed     []string
	dropped      []resourceauthmodels.ResourceRef
	consumeErr   error
	setTo        *resourceauth.SetMethodParams
	issuedFor    int
	verifiedWith resourceauth.LoginTarget
	kubeProxy    *resourceauth.KubernetesProxy
	resolver     resourceauth.KubernetesProxyResolver
}

func (f *fakeResourceAuth) VerifyKubernetes(_ context.Context, target resourceauth.LoginTarget, _ string, resolver resourceauth.KubernetesProxyResolver) (*resourceauth.KubernetesLogin, error) {
	f.verifiedWith, f.resolver = target, resolver
	if f.refusal != nil {
		return nil, f.refusal
	}
	return &resourceauth.KubernetesLogin{ConfigID: "config", Namespace: "infisical", ServiceAccountName: "gateway"}, nil
}

func (f *fakeResourceAuth) FindKubernetesProxyOf(context.Context, resourceauthmodels.ResourceRef) (*resourceauth.KubernetesProxy, error) {
	return f.kubeProxy, nil
}

// fakeReview refuses cycleErr and records each proxy it was asked about.
type fakeReview struct {
	cycleErr error
	checked  []KubernetesProxyChoice
}

func (r *fakeReview) ProxyResolver() resourceauth.KubernetesProxyResolver {
	return func(context.Context, resourceauth.KubernetesProxyRequest) (kubernetes.Target, error) {
		return kubernetes.Target{Name: "reviewer"}, nil
	}
}

func (r *fakeReview) AssertNoProxyCycle(_ context.Context, _ string, proxy KubernetesProxyChoice) error {
	r.checked = append(r.checked, proxy)
	return r.cycleErr
}

type attachCall struct {
	proxy    KubernetesProxy
	previous string
}

// fakeAttach refuses err and records each attach check.
type fakeAttach struct {
	err   error
	calls []attachCall
}

func (a *fakeAttach) AssertKubernetesProxyAttachable(_ context.Context, _ *auth.Identity, proxy KubernetesProxy, previous string) error {
	a.calls = append(a.calls, attachCall{proxy: proxy, previous: previous})
	return a.err
}

func (f *fakeResourceAuth) VerifyAws(_ context.Context, target resourceauth.LoginTarget, _ awssts.SignedRequest) (*resourceauth.AwsLogin, error) {
	f.verifiedWith = target
	if f.refusal != nil {
		return nil, f.refusal
	}
	return &resourceauth.AwsLogin{ConfigID: "config", PrincipalArn: "arn:aws:iam::123456789012:role/gw", AccountID: "123456789012"}, nil
}

func (f *fakeResourceAuth) VerifyGcp(_ context.Context, target resourceauth.LoginTarget, _ string) (*resourceauth.GcpLogin, error) {
	f.verifiedWith = target
	if f.refusal != nil {
		return nil, f.refusal
	}
	return &resourceauth.GcpLogin{ConfigID: "config", ServiceAccountEmail: "gw@example.iam.gserviceaccount.com"}, nil
}

func (f *fakeResourceAuth) VerifyEnrollmentToken(context.Context, string, resourceauthmodels.ResourceType) (*resourceauth.VerifiedEnrollmentToken, error) {
	if f.refusal != nil {
		return nil, f.refusal
	}
	return &resourceauth.VerifiedEnrollmentToken{Resource: f.tokenFor, EnrollmentTokenID: "token-id"}, nil
}

func (f *fakeResourceAuth) MintEnrollmentToken(context.Context, resourceauthmodels.ResourceRef, string) (*resourceauth.MintedEnrollmentToken, error) {
	return &resourceauth.MintedEnrollmentToken{ID: "token-id", Token: "minted", ExpiresAt: time.Now().Add(time.Hour)}, nil
}

func (f *fakeResourceAuth) IssueAccessToken(_ resourceauthmodels.ResourceRef, _ string, tokenVersion int) (string, error) {
	f.issuedFor = tokenVersion
	return "access-token", nil
}

func (f *fakeResourceAuth) FindMethod(context.Context, resourceauthmodels.ResourceRef) (resourceauthmodels.MethodType, error) {
	return f.method, nil
}

func (f *fakeResourceAuth) SetMethod(_ context.Context, in *resourceauth.SetMethodParams) (*resourceauth.AuthMethodView, error) {
	f.setTo = in
	return &resourceauth.AuthMethodView{Method: in.AuthMethod.Method}, nil
}

func (f *fakeResourceAuth) ConsumeEnrollmentToken(_ context.Context, id string) error {
	if f.consumeErr != nil {
		return f.consumeErr
	}
	f.consumed = append(f.consumed, id)
	return nil
}

func (f *fakeResourceAuth) DropPendingTokens(_ context.Context, resource resourceauthmodels.ResourceRef) error {
	f.dropped = append(f.dropped, resource)
	return nil
}

type loginHarness struct {
	fake   *gatewaytest.Fake
	orgID  string
	auth   *fakeResourceAuth
	review *fakeReview
	attach *fakeAttach
	deps   *LoginDeps
	svc    *LoginService
}

func newLoginHarness(t *testing.T) *loginHarness {
	t.Helper()
	fake := gatewaytest.NewFake()
	h := &loginHarness{
		fake: fake, orgID: fake.AddOrg("acme", ""), auth: &fakeResourceAuth{method: resourceauthmodels.MethodToken},
		review: &fakeReview{}, attach: &fakeAttach{},
	}
	stores := LoginStores{Gateways: fake.Gateways(), Relays: fake.Relays()}
	h.deps = &LoginDeps{
		Tx:            pgtx.NewInMemoryRunner(stores, fake.Snapshot),
		Gateways:      stores.Gateways,
		Relays:        stores.Relays,
		Permission:    fakePermission{},
		Verifier:      h.auth,
		Tokens:        h.auth,
		AuthMethods:   h.auth,
		AuthMethodsTx: func(*pgtx.Tx) AuthMethodsTx { return h.auth },
		Review:        h.review,
		Attach:        h.attach,
	}
	h.svc = NewLoginService(t.Context(), testLogger(), h.deps)
	return h
}

// connectedGateway is a gateway with a direct transport and a fresh heartbeat, so a test can
// tell whether a login or revoke cleared them.
func (h *loginHarness) connectedGateway(t *testing.T, identityID *string) *models.Gateway {
	t.Helper()
	now := time.Now()
	gateway, err := models.NewGateway(models.NewGatewayInput{OrgID: h.orgID, Name: "gw", IdentityID: identityID}, now)
	if err != nil {
		t.Fatal(err)
	}
	record := gateway.Record()
	address, ttl := "gateway.internal:8443", 1800
	record.DirectAddress, record.DirectHeartbeat, record.HeartbeatTTL = &address, &now, &ttl
	saved, err := h.fake.Gateways().Insert(t.Context(), models.RestoreGateway(record))
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

func (h *loginHarness) reload(t *testing.T, id string) models.GatewayRecord {
	t.Helper()
	gateway, err := h.fake.Gateways().FindByID(t.Context(), id, pgtx.Primary)
	if err != nil || gateway == nil {
		t.Fatalf("reload: %v %v", gateway, err)
	}
	return gateway.Record()
}

func gatewayRef(id string) resourceauthmodels.ResourceRef {
	return resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceGateway, ID: id}
}

func TestLogin_AwsIssuesATokenForTheBumpedVersion(t *testing.T) {
	h := newLoginHarness(t)
	gateway := h.connectedGateway(t, nil)

	result, err := h.svc.LoginWithAws(t.Context(), gatewayRef(gateway.ID()), awssts.SignedRequest{})
	if err != nil {
		t.Fatal(err)
	}
	if result.AccessToken != "access-token" || result.ResourceName != "gw" || result.OrgID != h.orgID || result.AccountID != "123456789012" {
		t.Fatalf("result = %+v", result)
	}
	after := h.reload(t, gateway.ID())
	if after.TokenVersion != gateway.TokenVersion()+1 || h.auth.issuedFor != after.TokenVersion {
		t.Fatalf("token version = %d, signed for %d", after.TokenVersion, h.auth.issuedFor)
	}
	if after.DirectHeartbeat != nil || after.HeartbeatTTL != nil {
		t.Fatalf("a login must clear the heartbeats: %+v", after)
	}
	if h.auth.verifiedWith.ResourceName != "gw" || h.auth.verifiedWith.OrgID != h.orgID {
		t.Fatalf("verified with %+v", h.auth.verifiedWith)
	}
}

func TestLogin_RefusedCredentialLeavesTheGatewayUntouched(t *testing.T) {
	h := newLoginHarness(t)
	gateway := h.connectedGateway(t, nil)
	refusal := resourceauthmodels.RefuseLogin("account_not_allowed", "Access denied", resourceauthmodels.LoginContext{ResourceID: gateway.ID()}, nil)
	h.auth.refusal = refusal

	_, err := h.svc.LoginWithGcp(t.Context(), gatewayRef(gateway.ID()), "jwt")
	var got *resourceauthmodels.LoginRefusalError
	if !errors.As(err, &got) || got != refusal {
		t.Fatalf("err = %v, want the refusal passed through for the audit log", err)
	}
	if after := h.reload(t, gateway.ID()); after.TokenVersion != gateway.TokenVersion() || after.DirectHeartbeat == nil {
		t.Fatalf("gateway changed: %+v", after)
	}
}

func TestLogin_UnknownResourceIsBadCredentials(t *testing.T) {
	h := newLoginHarness(t)

	_, err := h.svc.LoginWithAws(t.Context(), gatewayRef(uuid.NewString()), awssts.SignedRequest{})
	assertRefused(t, err, 401, "UnauthorizedError", "Invalid gateway credentials")

	relay, err := models.NewRelay(models.NewRelayInput{Name: "instance", Host: "relay.example.com"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	saved, err := h.fake.Relays().Insert(t.Context(), relay)
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.svc.LoginWithGcp(t.Context(), resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceRelay, ID: saved.ID()}, "jwt")
	assertRefused(t, err, 401, "UnauthorizedError", "Invalid relay credentials")
}

func TestLogin_TokenIsConsumedWithTheBump(t *testing.T) {
	h := newLoginHarness(t)
	gateway := h.connectedGateway(t, nil)
	h.auth.tokenFor = gatewayRef(gateway.ID())

	result, err := h.svc.LoginWithToken(t.Context(), "token", resourceauthmodels.ResourceGateway)
	if err != nil {
		t.Fatal(err)
	}
	if result.EnrollmentTokenID != "token-id" || result.ResourceID != gateway.ID() || result.AccessToken != "access-token" {
		t.Fatalf("result = %+v", result)
	}
	if len(h.auth.consumed) != 1 || h.reload(t, gateway.ID()).TokenVersion != gateway.TokenVersion()+1 {
		t.Fatalf("consumed = %v", h.auth.consumed)
	}
}

func TestLogin_TokenForADeletedGatewayIsNotFound(t *testing.T) {
	h := newLoginHarness(t)
	missing := uuid.NewString()
	h.auth.tokenFor = gatewayRef(missing)

	_, err := h.svc.LoginWithToken(t.Context(), "token", resourceauthmodels.ResourceGateway)
	assertRefused(t, err, 404, "NotFound", "Gateway "+missing+" not found")
}

func TestLogin_TokenAlreadySpentLeavesTheVersion(t *testing.T) {
	h := newLoginHarness(t)
	gateway := h.connectedGateway(t, nil)
	h.auth.tokenFor = gatewayRef(gateway.ID())
	h.auth.consumeErr = errors.New("already used")

	if _, err := h.svc.LoginWithToken(t.Context(), "token", resourceauthmodels.ResourceGateway); err == nil {
		t.Fatal("want the consume failure")
	}
	if after := h.reload(t, gateway.ID()); after.TokenVersion != gateway.TokenVersion() {
		t.Fatalf("token version bumped to %d without a consumed token", after.TokenVersion)
	}
}

func TestLogin_MintEnrollmentToken(t *testing.T) {
	h := newLoginHarness(t)
	gateway := h.connectedGateway(t, nil)

	minted, err := h.svc.MintEnrollmentToken(t.Context(), actorIn(h.orgID), gatewayRef(gateway.ID()))
	if err != nil || minted.Token != "minted" || minted.ResourceName != "gw" {
		t.Fatalf("minted = %+v %v", minted, err)
	}
	if after := h.reload(t, gateway.ID()); after.TokenVersion != gateway.TokenVersion() {
		t.Fatal("minting a token must not bump the token version")
	}

	other := h.fake.AddOrg("other", "")
	_, err = h.svc.MintEnrollmentToken(t.Context(), actorIn(other), gatewayRef(gateway.ID()))
	assertRefused(t, err, 404, "NotFound", "Gateway "+gateway.ID()+" not found")

	h.deps.Permission = fakePermission{denied: map[Action]bool{ActionEditGateways: true}}
	if _, err = h.svc.MintEnrollmentToken(t.Context(), actorIn(h.orgID), gatewayRef(gateway.ID())); err == nil {
		t.Fatal("want the permission refusal")
	}
}

func TestLogin_RevokeCutsTheGatewayOff(t *testing.T) {
	h := newLoginHarness(t)
	gateway := h.connectedGateway(t, nil)

	revoked, err := h.svc.RevokeAccess(t.Context(), actorIn(h.orgID), gatewayRef(gateway.ID()))
	if err != nil || revoked.Method != resourceauthmodels.MethodToken || revoked.ResourceName != "gw" {
		t.Fatalf("revoked = %+v %v", revoked, err)
	}
	after := h.reload(t, gateway.ID())
	if after.TokenVersion != gateway.TokenVersion()+1 || after.DirectAddress != nil || after.RelayID != nil {
		t.Fatalf("after revoke: %+v", after)
	}
	if len(h.auth.dropped) != 1 {
		t.Fatalf("pending tokens dropped = %v", h.auth.dropped)
	}
}

func TestLogin_RevokeRefusals(t *testing.T) {
	t.Run("no auth method configured", func(t *testing.T) {
		h := newLoginHarness(t)
		identity := h.fake.AddIdentity("legacy")
		gateway := h.connectedGateway(t, &identity)
		h.auth.method = ""

		_, err := h.svc.RevokeAccess(t.Context(), actorIn(h.orgID), gatewayRef(gateway.ID()))
		assertRefused(t, err, 404, "NotFound", "Gateway has no auth method configured")
	})
	t.Run("identity-bound gateway", func(t *testing.T) {
		h := newLoginHarness(t)
		identity := h.fake.AddIdentity("legacy")
		gateway := h.connectedGateway(t, &identity)

		_, err := h.svc.RevokeAccess(t.Context(), actorIn(h.orgID), gatewayRef(gateway.ID()))
		assertRefused(t, err, 400, "BadRequest", "Identity-bound gateways cannot be revoked directly. Create a new gateway with AWS, GCP, Kubernetes, or Token auth instead.")
		if after := h.reload(t, gateway.ID()); after.TokenVersion != gateway.TokenVersion() || after.DirectAddress == nil {
			t.Fatalf("gateway changed: %+v", after)
		}
	})
	t.Run("without the revoke permission", func(t *testing.T) {
		h := newLoginHarness(t)
		gateway := h.connectedGateway(t, nil)
		h.deps.Permission = fakePermission{denied: map[Action]bool{ActionRevokeGatewayAccess: true}}

		if _, err := h.svc.RevokeAccess(t.Context(), actorIn(h.orgID), gatewayRef(gateway.ID())); err == nil {
			t.Fatal("want the permission refusal")
		}
		if after := h.reload(t, gateway.ID()); after.TokenVersion != gateway.TokenVersion() {
			t.Fatalf("gateway changed: %+v", after)
		}
	})
}

func TestLogin_SetAuthMethod(t *testing.T) {
	h := newLoginHarness(t)
	gateway := h.connectedGateway(t, nil)
	input := resourceauth.SetMethodInput{Method: resourceauthmodels.MethodAws, Aws: &resourceauth.AwsInput{}}

	change, err := h.svc.SetAuthMethod(t.Context(), actorIn(h.orgID), gatewayRef(gateway.ID()), input)
	if err != nil || change.ResourceName != "gw" || change.AuthMethod.Method != resourceauthmodels.MethodAws {
		t.Fatalf("change = %+v %v", change, err)
	}
	if h.auth.setTo.OrgID != h.orgID || h.auth.setTo.Resource != gatewayRef(gateway.ID()) {
		t.Fatalf("set with %+v", h.auth.setTo)
	}
	if after := h.reload(t, gateway.ID()); after.TokenVersion != gateway.TokenVersion() {
		t.Fatal("switching the auth method must not bump the token version")
	}
}

func TestLogin_SetAuthMethodRefusesALegacyIdentityGateway(t *testing.T) {
	h := newLoginHarness(t)
	identity := h.fake.AddIdentity("legacy")
	gateway := h.connectedGateway(t, &identity)

	_, err := h.svc.SetAuthMethod(t.Context(), actorIn(h.orgID), gatewayRef(gateway.ID()), resourceauth.SetMethodInput{Method: resourceauthmodels.MethodToken})
	assertRefused(t, err, 400, "BadRequest", "This gateway is using legacy machine identity auth. Create a new gateway with the desired auth method instead of migrating this one.")
	if h.auth.setTo != nil {
		t.Fatal("the auth method was changed")
	}
}

func TestLogin_KubernetesVerifiesThroughTheGatewayResolver(t *testing.T) {
	h := newLoginHarness(t)
	gateway := h.connectedGateway(t, nil)

	result, err := h.svc.LoginWithKubernetes(t.Context(), gatewayRef(gateway.ID()), "jwt")
	if err != nil {
		t.Fatal(err)
	}
	if result.AccessToken != "access-token" || result.Namespace != "infisical" || result.ServiceAccountName != "gateway" {
		t.Fatalf("result = %+v", result)
	}
	if h.auth.resolver == nil {
		t.Fatal("Kubernetes login must be given the gateway proxy resolver")
	}
	if after := h.reload(t, gateway.ID()); after.TokenVersion != gateway.TokenVersion()+1 {
		t.Fatalf("token version = %d", after.TokenVersion)
	}
}

func TestLogin_KubernetesRefusalLeavesTheVersion(t *testing.T) {
	h := newLoginHarness(t)
	gateway := h.connectedGateway(t, nil)
	h.auth.refusal = errutil.Unauthorized("refused")

	if _, err := h.svc.LoginWithKubernetes(t.Context(), gatewayRef(gateway.ID()), "jwt"); err == nil {
		t.Fatal("login succeeded")
	}
	if after := h.reload(t, gateway.ID()); after.TokenVersion != gateway.TokenVersion() {
		t.Fatal("a refused login bumped the token version")
	}
}

func kubernetesMethod(gatewayID, poolID string, mode resourceauthmodels.KubernetesTokenReviewMode) resourceauth.SetMethodInput {
	return resourceauth.SetMethodInput{Method: resourceauthmodels.MethodKubernetes, Kubernetes: &resourceauth.KubernetesInput{
		KubernetesDestinationInput: resourceauth.KubernetesDestinationInput{GatewayV2ID: gatewayID, GatewayPoolID: poolID, TokenReviewMode: mode},
	}}
}

func TestLogin_SetKubernetesAuthMethod(t *testing.T) {
	h := newLoginHarness(t)
	gateway := h.connectedGateway(t, nil)
	h.auth.kubeProxy = &resourceauth.KubernetesProxy{GatewayV2ID: "old-reviewer", TokenReviewMode: resourceauthmodels.TokenReviewModeAPI}

	_, err := h.svc.SetAuthMethod(t.Context(), actorIn(h.orgID), gatewayRef(gateway.ID()), kubernetesMethod("reviewer", "", resourceauthmodels.TokenReviewModeAPI))
	if err != nil {
		t.Fatal(err)
	}
	if len(h.review.checked) != 1 || h.review.checked[0].GatewayV2ID != "reviewer" {
		t.Fatalf("cycle checks = %+v", h.review.checked)
	}
	if len(h.attach.calls) != 1 || h.attach.calls[0].previous != "old-reviewer" || h.attach.calls[0].proxy.GatewayID != "reviewer" {
		t.Fatalf("attach checks = %+v", h.attach.calls)
	}
	if h.auth.setTo == nil || h.auth.setTo.ProxyResolver == nil {
		t.Fatalf("set with %+v", h.auth.setTo)
	}
}

func TestLogin_SetKubernetesAuthMethodDropsAGatewayReviewerAsPreviousBinding(t *testing.T) {
	h := newLoginHarness(t)
	gateway := h.connectedGateway(t, nil)
	h.auth.kubeProxy = &resourceauth.KubernetesProxy{GatewayV2ID: "old-reviewer", TokenReviewMode: resourceauthmodels.TokenReviewModeGateway}

	if _, err := h.svc.SetAuthMethod(t.Context(), actorIn(h.orgID), gatewayRef(gateway.ID()), kubernetesMethod("reviewer", "", resourceauthmodels.TokenReviewModeAPI)); err != nil {
		t.Fatal(err)
	}
	if h.attach.calls[0].previous != "" {
		t.Fatalf("a gateway-review reviewer was kept as a previous binding: %+v", h.attach.calls)
	}
}

func TestLogin_SetKubernetesAuthMethodRefusals(t *testing.T) {
	cases := []struct {
		name    string
		arrange func(h *loginHarness)
		message string
	}{
		{"review cycle", func(h *loginHarness) { h.review.cycleErr = errutil.BadRequest("cycle") }, "cycle"},
		{"attach refused", func(h *loginHarness) { h.attach.err = errutil.Forbidden("attach denied") }, "attach denied"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newLoginHarness(t)
			gateway := h.connectedGateway(t, nil)
			tc.arrange(h)
			_, err := h.svc.SetAuthMethod(t.Context(), actorIn(h.orgID), gatewayRef(gateway.ID()), kubernetesMethod("reviewer", "", resourceauthmodels.TokenReviewModeAPI))
			if err == nil || err.Error() != tc.message {
				t.Fatalf("err = %v, want %q", err, tc.message)
			}
			if h.auth.setTo != nil {
				t.Fatal("the auth method was changed")
			}
		})
	}
}

func TestLogin_SetKubernetesAuthMethodOnARelaySkipsTheCycleCheck(t *testing.T) {
	h := newLoginHarness(t)
	relay, err := models.NewRelay(models.NewRelayInput{OrgID: &h.orgID, Name: "relay", Host: "relay.example.com"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.fake.Relays().Insert(t.Context(), relay); err != nil {
		t.Fatal(err)
	}
	ref := resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceRelay, ID: relay.ID()}
	if _, err := h.svc.SetAuthMethod(t.Context(), actorIn(h.orgID), ref, kubernetesMethod("reviewer", "", resourceauthmodels.TokenReviewModeAPI)); err != nil {
		t.Fatal(err)
	}
	if len(h.review.checked) != 0 || len(h.attach.calls) != 1 {
		t.Fatalf("checked %+v, attached %+v", h.review.checked, h.attach.calls)
	}
}
