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
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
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
	fake  *gatewaytest.Fake
	orgID string
	auth  *fakeResourceAuth
	deps  *LoginDeps
	svc   *LoginService
}

func newLoginHarness(t *testing.T) *loginHarness {
	t.Helper()
	fake := gatewaytest.NewFake()
	h := &loginHarness{fake: fake, orgID: fake.AddOrg("acme", ""), auth: &fakeResourceAuth{method: resourceauthmodels.MethodToken}}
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
