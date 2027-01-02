package service_test

import (
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	machineidentitytest "github.com/infisical/api/internal/domain/platform/machineidentity/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type universalAuthAdminHarness struct {
	*harness
	admin          *fakeAdminDeps
	universalAuths *machineidentitytest.FakeUniversalAuthStore
	secrets        *machineidentitytest.FakeClientSecretStore
	svc            *service.UniversalAuth
	actor          *auth.Identity
}

func newUniversalAuthAdminHarness(t *testing.T) *universalAuthAdminHarness {
	t.Helper()
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	h := newHarness(t)
	clock := func() time.Time { return h.now }
	th := &universalAuthAdminHarness{harness: h, secrets: machineidentitytest.NewFakeClientSecretStore(clock)}
	th.universalAuths = machineidentitytest.NewFakeUniversalAuthStore(th.secrets)
	th.admin = &fakeAdminDeps{
		orgRoles: map[string]bool{h.identity.ID() + ":" + h.orgID: true}, denied: map[service.IdentityAction]bool{},
		instanceAdmins: map[string]bool{}, ipAllowlisting: true,
	}
	h.identities.ReportAuthMethod(auth.IdentityAuthMethodUniversal, th.universalAuths.Has)
	stores := service.Stores{AccessTokens: h.tokens, Revocations: h.revocations, UniversalAuths: th.universalAuths, ClientSecrets: th.secrets}
	admin := service.NewAuthMethodAdmin(service.AuthMethodAdminDeps{
		Identities: h.identities, OrgRoles: th.admin, Permissions: th.admin, Admins: th.admin, Plans: th.admin, Events: th.admin,
		AccessTokens: h.accessToken, Now: clock,
		Tx: pgtx.NewInMemoryRunner(stores, func() func() {
			restoreConfigs, restoreSecrets := th.universalAuths.Snapshot(), th.secrets.Snapshot()
			events := len(th.admin.events)
			return func() {
				restoreConfigs()
				restoreSecrets()
				th.admin.events = th.admin.events[:events]
			}
		}),
	})
	th.svc = service.NewUniversalAuth(h.logger, service.UniversalAuthDeps{
		UniversalAuths: th.universalAuths, ClientSecrets: th.secrets,
		ClientSecretUsage: store.NewClientSecretUsageDebounceCache(h.ks), Lockouts: store.NewLockoutCache(h.ks, h.logger),
		Login: h.login, Admin: admin, AccessTokens: h.accessToken,
		Limits: fakeLimits{limits: licensemodels.NoResourceLimits()}, SaltRounds: 4, Now: clock,
	})
	th.actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.MustParse(h.orgID)}
	return th
}

func (th *universalAuthAdminHarness) attach(t *testing.T) *service.UniversalAuthConfig {
	t.Helper()
	enabled := true
	config, err := th.svc.Attach(t.Context(), th.actor, service.UniversalAuthSettings{
		IdentityID: th.identity.ID(), TTL: seconds(600), MaxTTL: seconds(3600), NumUsesLimit: seconds(0), Period: seconds(0),
		AccessTokenTrustedIPs: []string{"0.0.0.0/0", "::/0"}, ClientSecretTrustedIPs: []string{"0.0.0.0/0", "::/0"},
		LockoutEnabled: &enabled, LockoutThreshold: seconds(3), LockoutDurationSeconds: seconds(300), LockoutCounterResetSeconds: seconds(30),
	})
	if err != nil {
		t.Fatalf("Attach: %v", err)
	}
	return config
}

func (th *universalAuthAdminHarness) eventChanges() []string {
	var changes []string
	for _, event := range th.admin.events {
		changes = append(changes, eventChange(event))
	}
	return changes
}

func TestUniversalAuthAttachUpdateGetRevoke(t *testing.T) {
	th := newUniversalAuthAdminHarness(t)
	ctx := t.Context()
	id := th.identity.ID()

	_, err := th.svc.Get(ctx, th.actor, id)
	assertError(t, err, http.StatusNotFound, "Failed to find universal auth for identity with ID "+id)
	_, err = th.svc.Revoke(ctx, th.actor, id)
	assertError(t, err, http.StatusBadRequest, "The identity does not have universal auth")

	config := th.attach(t)
	r := config.UniversalAuth.Record()
	if config.OrgID != th.orgID || r.ClientID == "" || r.Lockout.Threshold != 3 || len(r.ClientSecretTrustedIPs) != 2 {
		t.Fatalf("attached: %+v", r)
	}
	_, err = th.svc.Attach(ctx, th.actor, service.UniversalAuthSettings{IdentityID: id})
	assertError(t, err, http.StatusBadRequest, "Failed to add universal auth to already configured identity")

	disabled := false
	updated, err := th.svc.Update(ctx, th.actor, service.UniversalAuthSettings{
		IdentityID: id, TTL: seconds(60), LockoutEnabled: &disabled, ClientSecretTrustedIPs: []string{"10.0.0.0/8"},
	})
	if err != nil {
		t.Fatal(err)
	}
	u := updated.UniversalAuth.Record()
	if updated.UniversalAuth.Policy().TTL() != 60 || updated.UniversalAuth.Policy().MaxTTL() != 3600 || u.Lockout.Enabled ||
		u.Lockout.Threshold != 3 || len(u.ClientSecretTrustedIPs) != 1 || u.ClientID != r.ClientID {
		t.Fatalf("updated: %+v", u)
	}
	if _, err := th.svc.Update(ctx, th.actor, service.UniversalAuthSettings{IdentityID: id, TTL: seconds(7200)}); err == nil {
		t.Fatal("Update accepted a TTL above the max TTL")
	}
	got, err := th.svc.Get(ctx, th.actor, id)
	if err != nil || got.UniversalAuth.Policy().TTL() != 60 {
		t.Fatalf("Get after refused update: %+v %v", got, err)
	}

	if _, err := th.svc.CreateClientSecret(ctx, th.actor, service.CreateClientSecretInput{IdentityID: id}); err != nil {
		t.Fatal(err)
	}
	revoked, err := th.svc.Revoke(ctx, th.actor, id)
	if err != nil || revoked.UniversalAuth.ID() != config.UniversalAuth.ID() {
		t.Fatalf("Revoke: %+v %v", revoked, err)
	}
	if th.universalAuths.Has(id) {
		t.Fatal("Revoke kept the config")
	}
	if live, _ := th.secrets.CountLive(ctx, config.UniversalAuth.ID(), true); live != 0 {
		t.Fatalf("Revoke kept %d client secrets", live)
	}

	want := []string{"added", "updated", "credential-added", "removed"}
	if got := th.eventChanges(); !slices.Equal(got, want) {
		t.Fatalf("events: %v, want %v", got, want)
	}
}

func TestUniversalAuthClientSecrets(t *testing.T) {
	th := newUniversalAuthAdminHarness(t)
	ctx := t.Context()
	id := th.identity.ID()

	_, err := th.svc.CreateClientSecret(ctx, th.actor, service.CreateClientSecretInput{IdentityID: id})
	assertError(t, err, http.StatusBadRequest, "The identity does not have universal auth")
	config := th.attach(t)

	created, err := th.svc.CreateClientSecret(ctx, th.actor, service.CreateClientSecretInput{IdentityID: id, Description: "ci", NumUsesLimit: 2, TTLSeconds: 60})
	if err != nil {
		t.Fatal(err)
	}
	c := created.ClientSecret.Record()
	if len(created.Secret) != 64 || c.Prefix != created.Secret[:4] || c.Hash == "" || c.Hash == created.Secret || c.NumUsesLimit != 2 || c.TTL != 60 {
		t.Fatalf("created: %+v", c)
	}
	login, err := th.svc.Login(ctx, service.UniversalAuthLoginInput{ClientID: config.UniversalAuth.Record().ClientID, ClientSecret: created.Secret, IPAddress: "10.0.0.1"})
	if err != nil {
		t.Fatalf("login with the created secret: %v", err)
	}

	listed, err := th.svc.ListClientSecrets(ctx, th.actor, id)
	if err != nil || len(listed) != 1 {
		t.Fatalf("ListClientSecrets: %d %v", len(listed), err)
	}
	found, err := th.svc.GetClientSecret(ctx, th.actor, id, c.ID)
	if err != nil || found.ClientSecret.ID() != c.ID || found.Secret != "" {
		t.Fatalf("GetClientSecret: %+v %v", found, err)
	}
	_, err = th.svc.GetClientSecret(ctx, th.actor, id, uuid.NewString())
	assertError(t, err, http.StatusNotFound, "Failed to find identity with ID "+id)

	th.admin.denied[service.IdentityActionDeleteToken] = true
	_, err = th.svc.RevokeClientSecret(ctx, th.actor, id, c.ID)
	assertError(t, err, http.StatusForbidden, "You are not allowed to delete-token on identity")
	delete(th.admin.denied, service.IdentityActionDeleteToken)
	if th.revocations.Count() != 0 {
		t.Fatal("a refused revoke wrote a revocation marker")
	}
	if kept, _ := th.svc.GetClientSecret(ctx, th.actor, id, c.ID); kept == nil || kept.ClientSecret.IsRevoked() {
		t.Fatal("a refused revoke changed the client secret")
	}

	th.now = th.now.Add(time.Minute)
	revoked, err := th.svc.RevokeClientSecret(ctx, th.actor, id, c.ID)
	if err != nil || !revoked.ClientSecret.IsRevoked() {
		t.Fatalf("RevokeClientSecret: %+v %v", revoked, err)
	}
	if th.revocations.Count() != 1 {
		t.Fatalf("revoke wrote %d revocation markers, want 1", th.revocations.Count())
	}
	if _, err := th.accessToken.Renew(ctx, login.Issued.AccessToken, ""); err == nil {
		t.Fatal("a token of the revoked client secret still renews")
	}
	if listed, _ := th.svc.ListClientSecrets(ctx, th.actor, id); len(listed) != 0 {
		t.Fatalf("revoked secret still listed: %d", len(listed))
	}
	if _, err := th.svc.Login(ctx, service.UniversalAuthLoginInput{ClientID: config.UniversalAuth.Record().ClientID, ClientSecret: created.Secret, IPAddress: "10.0.0.1"}); err == nil {
		t.Fatal("login with a revoked secret succeeded")
	}

	want := []string{"added", "credential-added", "credential-revoked"}
	if got := th.eventChanges(); !slices.Equal(got, want) {
		t.Fatalf("events: %v, want %v", got, want)
	}
}

func TestUniversalAuthClearLockouts(t *testing.T) {
	th := newUniversalAuthAdminHarness(t)
	ctx := t.Context()
	id := th.identity.ID()

	_, err := th.svc.ClearLockouts(ctx, th.actor, id)
	assertError(t, err, http.StatusBadRequest, "The identity does not have universal auth")
	config := th.attach(t)
	clientID := config.UniversalAuth.Record().ClientID
	for range 3 {
		_, _ = th.svc.Login(ctx, service.UniversalAuthLoginInput{ClientID: clientID, ClientSecret: "wrong", IPAddress: "10.0.0.1"})
	}

	th.admin.denied[service.IdentityActionEdit] = true
	_, err = th.svc.ClearLockouts(ctx, th.actor, id)
	assertError(t, err, http.StatusForbidden, "You are not allowed to edit on identity")
	delete(th.admin.denied, service.IdentityActionEdit)

	cleared, err := th.svc.ClearLockouts(ctx, th.actor, id)
	if err != nil || cleared.Deleted != 1 {
		t.Fatalf("ClearLockouts: %+v %v", cleared, err)
	}
	if again, _ := th.svc.ClearLockouts(ctx, th.actor, id); again.Deleted != 0 {
		t.Fatalf("second clear deleted %d", again.Deleted)
	}
}
