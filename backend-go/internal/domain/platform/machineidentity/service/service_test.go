package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	machineidentitytest "github.com/infisical/api/internal/domain/platform/machineidentity/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeMemberships struct {
	// active maps "identityID:orgID" to the membership's isActive.
	active map[string]bool
	logins []string
}

func (m *fakeMemberships) FindEffectiveOrgMembership(_ context.Context, identityID, orgID string) (*service.OrgMembership, error) {
	isActive, ok := m.active[identityID+":"+orgID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	return &service.OrgMembership{IsActive: isActive}, nil
}

func (m *fakeMemberships) RecordIdentityLogin(_ context.Context, identityID, _ string, _ *string, method auth.IdentityAuthMethod) error {
	m.logins = append(m.logins, identityID+":"+string(method))
	return nil
}

type fakeOrganizations struct{ orgs map[string]*service.Org }

func (o *fakeOrganizations) FindAnyOrganization(_ context.Context, orgID string) (*service.Org, error) {
	return o.orgs[orgID], nil
}

func (o *fakeOrganizations) FindSubOrganizationInRootBySlug(_ context.Context, rootOrgID, slug string) (*service.Org, error) {
	for _, org := range o.orgs {
		if org.RootOrgID == rootOrgID && org.Slug == slug {
			return org, nil
		}
	}
	return nil, nil //nolint:nilnil // absent row
}

type harness struct {
	now         time.Time
	identities  *machineidentitytest.FakeIdentityStore
	tokens      *machineidentitytest.FakeAccessTokenStore
	revocations *machineidentitytest.FakeRevocationStore
	memberships *fakeMemberships
	tokenUses   *store.TokenUsesCache
	accessToken *service.AccessTokens
	login       *service.Login
	identity    *models.Identity
	orgID       string
	subOrgID    string
	ks          keystore.KeyStore
	logger      *slog.Logger
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), orgID: uuid.NewString(), subOrgID: uuid.NewString()}
	clock := func() time.Time { return h.now }
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	ks := keystore.NewMemoryKeyStoreWithClock(clock)
	h.ks, h.logger = ks, logger

	h.identities = machineidentitytest.NewFakeIdentityStore()
	h.tokens = machineidentitytest.NewFakeAccessTokenStore(h.identities, clock)
	h.revocations = machineidentitytest.NewFakeRevocationStore(clock)
	identity, err := models.NewIdentity(models.NewIdentityInput{Name: "ci-runner", OrgID: h.orgID}, h.now)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.identities.Insert(t.Context(), identity); err != nil {
		t.Fatal(err)
	}
	h.identity, _ = h.identities.FindByID(t.Context(), identity.ID())
	h.memberships = &fakeMemberships{active: map[string]bool{identity.ID() + ":" + h.orgID: true}}
	organizations := &fakeOrganizations{orgs: map[string]*service.Org{
		h.orgID:    {ID: h.orgID, Name: "Acme", Slug: "acme"},
		h.subOrgID: {ID: h.subOrgID, Name: "Team", Slug: "team", RootOrgID: h.orgID, ParentOrgID: h.orgID},
	}}
	stores := service.Stores{AccessTokens: h.tokens, Revocations: h.revocations}
	h.tokenUses = store.NewTokenUsesCache(ks)
	h.accessToken = service.NewAccessTokens(logger, service.AccessTokenDeps{
		Config:       service.AccessTokenConfig{AuthSecret: "test-auth-secret", MaxTokenAgeSeconds: 2592000},
		AccessTokens: h.tokens, Revocations: h.revocations,
		Tx: pgtx.NewInMemoryRunner(stores, func() func() {
			restoreTokens, restoreRevocations := h.tokens.Snapshot(), h.revocations.Snapshot()
			return func() { restoreTokens(); restoreRevocations() }
		}),
		RevocationCache: store.NewRevocationCache(ks), TokenUses: h.tokenUses, TrustedIPs: store.NewTrustedIPCache(ks, logger),
		Memberships: h.memberships, Organizations: organizations, Now: clock,
	})
	h.login = service.NewLogin(logger, service.LoginDeps{
		Identities: h.identities, Organizations: organizations, Memberships: h.memberships, LoginRecorder: h.memberships,
		LastLogin: store.NewLastLoginDebounceCache(ks), AccessTokens: h.accessToken,
	})
	return h
}

func policy(t *testing.T, r models.AccessTokenPolicyRecord) models.AccessTokenPolicy {
	t.Helper()
	p, err := models.NewAccessTokenPolicy(r)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func (h *harness) loginInput(t *testing.T, r models.AccessTokenPolicyRecord) service.LoginInput {
	return service.LoginInput{
		IdentityID: h.identity.ID(), AuthMethod: auth.IdentityAuthMethodUniversal, Policy: policy(t, r),
		Verify: func(context.Context, *models.Identity, *service.Org) (*service.VerifiedLogin, error) {
			return &service.VerifiedLogin{}, nil
		},
	}
}

func assertError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) {
		t.Fatalf("want *errutil.Error %d %q, got %v", status, message, err)
	}
	if apiErr.Status != status || apiErr.Message != message {
		t.Fatalf("want %d %q, got %d %q", status, message, apiErr.Status, apiErr.Message)
	}
}

func TestLoginIssuesRenewableToken(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	issued, identity, err := h.login.Login(ctx, h.loginInput(t, models.AccessTokenPolicyRecord{TTL: 600, MaxTTL: 3600}))
	if err != nil {
		t.Fatal(err)
	}
	if identity.ID() != h.identity.ID() || issued.TTL != 600 || strings.Count(issued.AccessToken, ".") != 2 {
		t.Fatalf("unexpected issue: ttl=%d token=%q", issued.TTL, issued.AccessToken)
	}
	if len(h.memberships.logins) != 1 {
		t.Fatalf("last login recorded %d times, want 1", len(h.memberships.logins))
	}

	h.now = h.now.Add(5 * time.Minute)
	renewed, err := h.accessToken.Renew(ctx, issued.AccessToken, "")
	if err != nil {
		t.Fatal(err)
	}
	if renewed.ExpiresIn != 600 || renewed.MaxTTL != 3600 {
		t.Fatalf("renewed: %+v", renewed)
	}

	// The first JWT lived ten minutes; the token id only renews through a JWT that is still valid.
	h.now = h.now.Add(6 * time.Minute)
	_, err = h.accessToken.Renew(ctx, issued.AccessToken, "")
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Name != "TokenError" || apiErr.Message != "jwt expired" {
		t.Fatalf("want TokenError jwt expired, got %v", err)
	}
}

func TestRenewStopsAtMaxTTL(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	issued, _, err := h.login.Login(ctx, h.loginInput(t, models.AccessTokenPolicyRecord{TTL: 600, MaxTTL: 900}))
	if err != nil {
		t.Fatal(err)
	}
	h.now = h.now.Add(9 * time.Minute)
	renewed, err := h.accessToken.Renew(ctx, issued.AccessToken, "")
	if err != nil {
		t.Fatal(err)
	}
	if renewed.ExpiresIn != 360 {
		t.Fatalf("ExpiresIn = %d, want the 360s left of the max TTL", renewed.ExpiresIn)
	}
}

func TestLoginSecondLoginWithinDebounceDoesNotRecordAgain(t *testing.T) {
	h := newHarness(t)
	in := h.loginInput(t, models.AccessTokenPolicyRecord{TTL: 600, MaxTTL: 3600})
	for range 2 {
		if _, _, err := h.login.Login(t.Context(), in); err != nil {
			t.Fatal(err)
		}
	}
	if len(h.memberships.logins) != 1 {
		t.Fatalf("last login recorded %d times, want 1", len(h.memberships.logins))
	}
}

func TestLoginSeedsUsesCounter(t *testing.T) {
	h := newHarness(t)
	issued, _, err := h.login.Login(t.Context(), h.loginInput(t, models.AccessTokenPolicyRecord{TTL: 600, MaxTTL: 3600, NumUsesLimit: 3}))
	if err != nil {
		t.Fatal(err)
	}
	remaining, err := h.tokenUses.FindRemaining(t.Context(), h.identity.ID(), issued.Token.ID())
	if err != nil || remaining == nil || *remaining != 3 {
		t.Fatalf("remaining = %v, %v; want 3", remaining, err)
	}
	if err := h.tokenUses.SetRemaining(t.Context(), h.identity.ID(), issued.Token.ID(), 0, 3600); err != nil {
		t.Fatal(err)
	}
	_, err = h.accessToken.Renew(t.Context(), issued.AccessToken, "")
	assertError(t, err, 401, "Cannot renew exhausted access token")
}

func TestLoginRefusals(t *testing.T) {
	standard := models.AccessTokenPolicyRecord{TTL: 600, MaxTTL: 3600}

	t.Run("unknown identity", func(t *testing.T) {
		h := newHarness(t)
		in := h.loginInput(t, standard)
		in.IdentityID = uuid.NewString()
		_, _, err := h.login.Login(t.Context(), in)
		assertError(t, err, 401, "Identity not found")
	})

	t.Run("failed verification issues nothing", func(t *testing.T) {
		h := newHarness(t)
		in := h.loginInput(t, standard)
		in.Verify = func(_ context.Context, identity *models.Identity, _ *service.Org) (*service.VerifiedLogin, error) {
			return nil, identity.LoginRefusal("Invalid credentials", "invalid_credentials", "")
		}
		_, _, err := h.login.Login(t.Context(), in)
		assertError(t, err, 401, "Invalid credentials")
		if len(h.memberships.logins) != 0 {
			t.Fatal("a refused login must not record a last login")
		}
	})

	t.Run("disabled identity", func(t *testing.T) {
		h := newHarness(t)
		h.identity.Disable(h.now)
		if err := h.identities.Update(t.Context(), h.identity); err != nil {
			t.Fatal(err)
		}
		authorized := false
		in := h.loginInput(t, standard)
		in.Verify = func(context.Context, *models.Identity, *service.Org) (*service.VerifiedLogin, error) {
			return &service.VerifiedLogin{OnAuthorized: func(context.Context) error { authorized = true; return nil }}, nil
		}
		_, _, err := h.login.Login(t.Context(), in)
		assertError(t, err, 401, "Failed to authenticate: this machine identity is disabled. Ask an admin to enable it.")
		if authorized || len(h.memberships.logins) != 0 {
			t.Fatal("a disabled identity must not reach OnAuthorized or record a last login")
		}
	})

	t.Run("sub organization not found", func(t *testing.T) {
		h := newHarness(t)
		in := h.loginInput(t, standard)
		in.OrganizationSlug = "missing"
		_, _, err := h.login.Login(t.Context(), in)
		assertError(t, err, 404, "Sub organization with slug missing not found")
		in.SubOrganizationNoun = "name"
		_, _, err = h.login.Login(t.Context(), in)
		assertError(t, err, 404, "Sub organization with name missing not found")
	})

	t.Run("sub organization without membership", func(t *testing.T) {
		h := newHarness(t)
		in := h.loginInput(t, standard)
		in.OrganizationSlug = "team"
		_, _, err := h.login.Login(t.Context(), in)
		assertError(t, err, 401, "Identity not authorized to access sub organization team")
		var apiErr *errutil.Error
		errors.As(err, &apiErr)
		details := models.LoginRefusalOf(err)
		ok := details != nil && apiErr.Details == nil
		if !ok || details.ReasonCode != "sub_org_unauthorized" || details.IdentityID != h.identity.ID() || details.OrgID != h.orgID {
			t.Fatalf("details = %+v, body details = %+v", details, apiErr.Details)
		}
	})
}

func TestLoginScopesTokenToSubOrganization(t *testing.T) {
	h := newHarness(t)
	h.memberships.active[h.identity.ID()+":"+h.subOrgID] = true
	in := h.loginInput(t, models.AccessTokenPolicyRecord{TTL: 600, MaxTTL: 3600})
	in.OrganizationSlug = "team"
	issued, _, err := h.login.Login(t.Context(), in)
	if err != nil {
		t.Fatal(err)
	}
	if sub := issued.Token.SubOrganizationID(); sub == nil || *sub != h.subOrgID {
		t.Fatalf("SubOrganizationID = %v, want %s", sub, h.subOrgID)
	}

	// The token is scoped to the sub-organization, so losing that membership refuses it.
	delete(h.memberships.active, h.identity.ID()+":"+h.subOrgID)
	_, err = h.accessToken.Renew(t.Context(), issued.AccessToken, "")
	assertError(t, err, 401, models.DenyMessage(models.DenyOrgMembership, models.DenyPrefixRenew))
}

func TestRevoke(t *testing.T) {
	standard := models.AccessTokenPolicyRecord{TTL: 600, MaxTTL: 3600}

	t.Run("a revoked token cannot renew, other tokens can", func(t *testing.T) {
		h := newHarness(t)
		ctx := t.Context()
		first, _, _ := h.login.Login(ctx, h.loginInput(t, standard))
		second, _, _ := h.login.Login(ctx, h.loginInput(t, standard))
		if _, err := h.accessToken.Renew(ctx, first.AccessToken, ""); err != nil {
			t.Fatalf("renew before revoke (caches an allow verdict): %v", err)
		}
		revoked, err := h.accessToken.Revoke(ctx, first.AccessToken)
		if err != nil || revoked.ID != first.Token.ID() || revoked.IdentityID != h.identity.ID() {
			t.Fatalf("Revoke: %+v %v", revoked, err)
		}
		_, err = h.accessToken.Renew(ctx, first.AccessToken, "")
		assertError(t, err, 401, models.DenyMessage(models.DenyToken, models.DenyPrefixRenew))
		if _, err := h.accessToken.Renew(ctx, second.AccessToken, ""); err != nil {
			t.Fatalf("second token: %v", err)
		}
	})

	t.Run("revoking every token of the identity spares later logins", func(t *testing.T) {
		h := newHarness(t)
		ctx := t.Context()
		before, _, _ := h.login.Login(ctx, h.loginInput(t, standard))
		h.now = h.now.Add(time.Minute)
		if err := h.accessToken.RevokeAllForIdentity(ctx, h.identity.ID()); err != nil {
			t.Fatal(err)
		}
		_, err := h.accessToken.Renew(ctx, before.AccessToken, "")
		assertError(t, err, 401, models.DenyMessage(models.DenyIdentity, models.DenyPrefixRenew))
		h.now = h.now.Add(time.Minute)
		after, _, _ := h.login.Login(ctx, h.loginInput(t, standard))
		if _, err := h.accessToken.Renew(ctx, after.AccessToken, ""); err != nil {
			t.Fatalf("token issued after the revocation: %v", err)
		}
	})

	t.Run("a forged token is refused and writes no marker", func(t *testing.T) {
		h := newHarness(t)
		issued, _, _ := h.login.Login(t.Context(), h.loginInput(t, standard))
		forged := issued.AccessToken[:len(issued.AccessToken)-4] + "AAAA"
		_, err := h.accessToken.Revoke(t.Context(), forged)
		var apiErr *errutil.Error
		if !errors.As(err, &apiErr) || apiErr.Status != 403 || apiErr.Name != "TokenError" {
			t.Fatalf("want 403 TokenError, got %v", err)
		}
		if h.revocations.Count() != 0 {
			t.Fatal("a refused revoke must not write a marker")
		}
	})

	t.Run("an inactive membership refuses until it is reactivated", func(t *testing.T) {
		h := newHarness(t)
		ctx := t.Context()
		issued, _, _ := h.login.Login(ctx, h.loginInput(t, standard))
		key := h.identity.ID() + ":" + h.orgID
		h.memberships.active[key] = false
		_, err := h.accessToken.Renew(ctx, issued.AccessToken, "")
		assertError(t, err, 401, models.DenyMessage(models.DenyOrgMembershipInactive, models.DenyPrefixRenew))
		h.memberships.active[key] = true
		h.accessToken.BumpRevocationVersion(ctx, h.identity.ID())
		if _, err := h.accessToken.Renew(ctx, issued.AccessToken, ""); err != nil {
			t.Fatalf("after reactivation: %v", err)
		}
	})
}

func TestIssuePersistedStoresRowWithoutUsesCounter(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	name := "deploy"
	issued, err := h.accessToken.IssuePersisted(ctx, service.Stores{AccessTokens: h.tokens, Revocations: h.revocations}, service.IssueInput{
		IdentityID: h.identity.ID(), IdentityName: h.identity.Name(), AuthMethod: auth.IdentityAuthMethodToken,
		OrgID: h.orgID, RootOrgID: h.orgID, ParentOrgID: h.orgID,
		Policy: policy(t, models.AccessTokenPolicyRecord{TTL: 600, MaxTTL: 3600, NumUsesLimit: 2}),
	}, &name)
	if err != nil {
		t.Fatal(err)
	}
	row, err := h.tokens.FindForAuthMethod(ctx, issued.Token.ID(), auth.IdentityAuthMethodToken, true)
	if err != nil || row == nil || row.Name() == nil || *row.Name() != "deploy" {
		t.Fatalf("stored row: %+v %v", row, err)
	}
	if remaining, _ := h.tokenUses.FindRemaining(ctx, h.identity.ID(), issued.Token.ID()); remaining != nil {
		t.Fatalf("uses counter seeded at issue: %d", *remaining)
	}
}

func TestPruneDeletesExpiredRowsAndMarkers(t *testing.T) {
	h := newHarness(t)
	ctx := t.Context()
	in := service.IssueInput{
		IdentityID: h.identity.ID(), IdentityName: h.identity.Name(), AuthMethod: auth.IdentityAuthMethodToken,
		OrgID: h.orgID, RootOrgID: h.orgID, ParentOrgID: h.orgID,
	}
	stores := service.Stores{AccessTokens: h.tokens, Revocations: h.revocations}
	in.Policy = policy(t, models.AccessTokenPolicyRecord{TTL: 60, MaxTTL: 60})
	short, _ := h.accessToken.IssuePersisted(ctx, stores, in, nil)
	in.Policy = policy(t, models.AccessTokenPolicyRecord{TTL: 3600, MaxTTL: 3600})
	long, _ := h.accessToken.IssuePersisted(ctx, stores, in, nil)
	if err := h.accessToken.RevokeToken(ctx, short.Token.ID(), h.identity.ID(), h.now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}

	h.now = h.now.Add(10 * time.Minute)
	if deleted := h.accessToken.PruneExpiredTokens(ctx); deleted != 1 {
		t.Fatalf("pruned %d tokens, want 1", deleted)
	}
	if row, _ := h.tokens.FindByID(ctx, long.Token.ID()); row == nil {
		t.Fatal("the live token was pruned")
	}
	if deleted := h.accessToken.PruneExpiredRevocations(ctx); deleted != 1 || h.revocations.Count() != 0 {
		t.Fatalf("pruned %d markers, %d left", deleted, h.revocations.Count())
	}
}
