package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	machineidentitytest "github.com/infisical/api/internal/domain/platform/machineidentity/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// fakeAdminDeps stands in for Access Control, Instance Config, License and Events.
type fakeAdminDeps struct {
	orgRoles         map[string]bool
	denied           map[service.IdentityAction]bool
	boundaryRefused  bool
	instanceAdmins   map[string]bool
	ipAllowlisting   bool
	events           []eventmodels.Input
	permissionChecks []service.IdentityAction
}

func (f *fakeAdminDeps) HoldsOrgRole(_ context.Context, identityID, orgID string) (bool, error) {
	return f.orgRoles[identityID+":"+orgID], nil
}

func (f *fakeAdminDeps) AssertAccess(_ context.Context, _ *auth.Identity, _ *models.Identity, action service.IdentityAction) error {
	f.permissionChecks = append(f.permissionChecks, action)
	if f.denied[action] {
		return errutil.Forbidden("You are not allowed to %s on identity", action).WithName("PermissionDenied")
	}
	return nil
}

func (f *fakeAdminDeps) AssertAuthAccess(ctx context.Context, actor *auth.Identity, identity *models.Identity, action service.IdentityAction, boundaryMessage string) error {
	if err := f.AssertAccess(ctx, actor, identity, action); err != nil {
		return err
	}
	if f.boundaryRefused {
		return errutil.Forbidden("%s", boundaryMessage).WithName("PermissionBoundaryError")
	}
	return nil
}

func (f *fakeAdminDeps) IsInstanceAdminIdentity(_ context.Context, identityID string) (bool, error) {
	return f.instanceAdmins[identityID], nil
}

func (f *fakeAdminDeps) IPAllowlistingAllowed(context.Context, string) (bool, error) {
	return f.ipAllowlisting, nil
}

func (f *fakeAdminDeps) EmitIn(_ context.Context, _ *pgtx.Tx, events []eventmodels.Input) error {
	f.events = append(f.events, events...)
	return nil
}

type fakeLimits struct{ limits licensemodels.ResourceLimits }

func (l fakeLimits) ResourceLimits(context.Context, string) licensemodels.ResourceLimits {
	return l.limits
}

type tokenAuthHarness struct {
	*harness
	admin      *fakeAdminDeps
	tokenAuths *machineidentitytest.FakeTokenAuthStore
	svc        *service.TokenAuth
	actor      *auth.Identity
}

func newTokenAuthHarness(t *testing.T) *tokenAuthHarness {
	t.Helper()
	h := newHarness(t)
	clock := func() time.Time { return h.now }
	th := &tokenAuthHarness{harness: h, tokenAuths: machineidentitytest.NewFakeTokenAuthStore()}
	th.admin = &fakeAdminDeps{
		orgRoles: map[string]bool{h.identity.ID() + ":" + h.orgID: true}, denied: map[service.IdentityAction]bool{},
		instanceAdmins: map[string]bool{}, ipAllowlisting: true,
	}
	h.identities.ReportAuthMethod(auth.IdentityAuthMethodToken, th.tokenAuths.Has)
	stores := service.Stores{AccessTokens: h.tokens, Revocations: h.revocations, TokenAuths: th.tokenAuths}
	admin := service.NewAuthMethodAdmin(service.AuthMethodAdminDeps{
		Identities: h.identities, OrgRoles: th.admin, Permissions: th.admin, Admins: th.admin, Plans: th.admin, Events: th.admin,
		AccessTokens: h.accessToken, Now: clock,
		Tx: pgtx.NewInMemoryRunner(stores, func() func() {
			restoreTokens, restoreRevocations, restoreConfigs := h.tokens.Snapshot(), h.revocations.Snapshot(), th.tokenAuths.Snapshot()
			events := len(th.admin.events)
			return func() {
				restoreTokens()
				restoreRevocations()
				restoreConfigs()
				th.admin.events = th.admin.events[:events]
			}
		}),
	})
	th.svc = service.NewTokenAuth(service.TokenAuthDeps{
		Admin: admin, TokenAuths: th.tokenAuths, Tokens: h.tokens, AccessTokens: h.accessToken, Login: h.login,
		Limits: fakeLimits{limits: licensemodels.NoResourceLimits()}, MaxTokenAgeSeconds: 2592000, Now: clock,
	})
	orgID := uuid.MustParse(h.orgID)
	th.actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID}
	return th
}

func seconds(v int64) *int64 { return &v }

func (th *tokenAuthHarness) attach(t *testing.T) *service.TokenAuthConfig {
	t.Helper()
	config, err := th.svc.Attach(t.Context(), th.actor, service.TokenAuthSettings{
		IdentityID: th.identity.ID(), TTL: seconds(600), MaxTTL: seconds(3600), NumUsesLimit: seconds(0),
		TrustedIPs: []string{"0.0.0.0/0", "::/0"},
	})
	if err != nil {
		t.Fatalf("Attach: %v", err)
	}
	return config
}

func (th *tokenAuthHarness) eventChanges() []string {
	var changes []string
	for _, event := range th.admin.events {
		changes = append(changes, eventChange(event))
	}
	return changes
}

func TestTokenAuthAttachUpdateGetRevoke(t *testing.T) {
	th := newTokenAuthHarness(t)
	ctx := t.Context()

	config := th.attach(t)
	if config.OrgID != th.orgID || config.TokenAuth.Policy().TTL() != 600 || len(config.TokenAuth.Policy().TrustedIPs()) != 2 {
		t.Fatalf("attached: %+v", config.TokenAuth.Record())
	}
	if _, err := th.svc.Attach(ctx, th.actor, service.TokenAuthSettings{IdentityID: th.identity.ID()}); err == nil {
		t.Fatal("second Attach succeeded")
	} else {
		assertError(t, err, http.StatusBadRequest, "Failed to add Token Auth to already configured identity")
	}

	updated, err := th.svc.Update(ctx, th.actor, service.TokenAuthSettings{IdentityID: th.identity.ID(), TTL: seconds(60)})
	if err != nil || updated.TokenAuth.Policy().TTL() != 60 || updated.TokenAuth.Policy().MaxTTL() != 3600 || len(updated.TokenAuth.Policy().TrustedIPs()) != 2 {
		t.Fatalf("Update: %+v %v", updated, err)
	}
	if _, err := th.svc.Update(ctx, th.actor, service.TokenAuthSettings{IdentityID: th.identity.ID(), TTL: seconds(7200)}); err == nil {
		t.Fatal("Update accepted a TTL above the max TTL")
	}
	got, err := th.svc.Get(ctx, th.actor, th.identity.ID())
	if err != nil || got.TokenAuth.Policy().TTL() != 60 {
		t.Fatalf("Get after refused update: %+v %v", got, err)
	}

	created, err := th.svc.CreateToken(ctx, th.actor, service.CreateTokenInput{IdentityID: th.identity.ID()})
	if err != nil {
		t.Fatal(err)
	}
	revoked, err := th.svc.Revoke(ctx, th.actor, th.identity.ID())
	if err != nil || revoked.TokenAuth.ID() != config.TokenAuth.ID() {
		t.Fatalf("Revoke: %+v %v", revoked, err)
	}
	if token, _ := th.tokens.FindForAuthMethod(ctx, created.Token.ID(), auth.IdentityAuthMethodToken, false); token != nil {
		t.Fatal("Revoke kept the method's tokens")
	}
	if th.revocations.Count() != 1 {
		t.Fatalf("Revoke wrote %d revocation markers, want 1", th.revocations.Count())
	}
	_, err = th.svc.Get(ctx, th.actor, th.identity.ID())
	assertError(t, err, http.StatusNotFound, "Token Auth configuration not found for identity")
	_, err = th.svc.Revoke(ctx, th.actor, th.identity.ID())
	assertError(t, err, http.StatusBadRequest, "The identity does not have Token Auth")
	_, err = th.svc.Update(ctx, th.actor, service.TokenAuthSettings{IdentityID: th.identity.ID()})
	assertError(t, err, http.StatusBadRequest, "The identity does not have token auth")

	want := []string{"added", "updated", "credential-added", "removed"}
	if got := th.eventChanges(); !slices.Equal(got, want) {
		t.Fatalf("events: %v, want %v", got, want)
	}
}

func TestTokenAuthRefusals(t *testing.T) {
	th := newTokenAuthHarness(t)
	ctx := t.Context()
	settings := service.TokenAuthSettings{IdentityID: th.identity.ID(), TrustedIPs: []string{"0.0.0.0/0"}}

	_, err := th.svc.Attach(ctx, th.actor, service.TokenAuthSettings{IdentityID: uuid.NewString()})
	if apiErr := (*errutil.Error)(nil); !errors.As(err, &apiErr) || apiErr.Status != http.StatusNotFound {
		t.Fatalf("unknown identity: %v", err)
	}

	th.admin.denied[service.IdentityActionEditAuth] = true
	_, err = th.svc.Attach(ctx, th.actor, settings)
	assertError(t, err, http.StatusForbidden, "You are not allowed to edit-auth on identity")
	delete(th.admin.denied, service.IdentityActionEditAuth)

	th.admin.boundaryRefused = true
	_, err = th.svc.Attach(ctx, th.actor, settings)
	assertError(t, err, http.StatusForbidden, "Failed to add token auth to identity with more privileged role")
	th.admin.boundaryRefused = false

	th.admin.instanceAdmins[th.identity.ID()] = true
	_, err = th.svc.Attach(ctx, th.actor, settings)
	assertError(t, err, http.StatusForbidden, "You are attempting to modify an instance admin identity. This requires elevated instance admin privileges")
	th.admin.instanceAdmins = map[string]bool{}

	otherOrg := *th.actor
	otherOrg.OrgID = uuid.New()
	th.admin.orgRoles[th.identity.ID()+":"+otherOrg.OrgID.String()] = true
	_, err = th.svc.Attach(ctx, &otherOrg, settings)
	assertError(t, err, http.StatusForbidden, "Sub organization not authorized to access this identity")

	th.admin.ipAllowlisting = false
	if _, err = th.svc.Attach(ctx, th.actor, service.TokenAuthSettings{IdentityID: th.identity.ID(), TrustedIPs: []string{"10.0.0.0/8"}}); err == nil {
		t.Fatal("Attach accepted restricted IPs without the plan feature")
	}

	if th.tokenAuths.Has(th.identity.ID()) || len(th.admin.events) != 0 {
		t.Fatalf("a refused attach changed state: events %v", th.eventChanges())
	}
}

func TestTokenAuthTokens(t *testing.T) {
	th := newTokenAuthHarness(t)
	ctx := t.Context()

	_, err := th.svc.CreateToken(ctx, th.actor, service.CreateTokenInput{IdentityID: th.identity.ID()})
	assertError(t, err, http.StatusBadRequest, "The identity does not have Token Auth")
	th.attach(t)

	name := "deploy"
	created, err := th.svc.CreateToken(ctx, th.actor, service.CreateTokenInput{IdentityID: th.identity.ID(), Name: &name})
	if err != nil || created.AccessToken == "" || created.Token.Name() == nil || *created.Token.Name() != "deploy" || created.Token.TTL() != 600 {
		t.Fatalf("CreateToken: %+v %v", created, err)
	}
	if len(th.memberships.logins) != 1 {
		t.Fatalf("logins recorded: %v", th.memberships.logins)
	}

	listed, err := th.svc.ListTokens(ctx, th.actor, th.identity.ID(), 0, 20)
	if err != nil || listed.TotalCount != 1 || len(listed.Tokens) != 1 {
		t.Fatalf("ListTokens: %+v %v", listed, err)
	}
	got, err := th.svc.GetToken(ctx, th.actor, created.Token.ID())
	if err != nil || got.Token.ID() != created.Token.ID() || got.Identity.ID() != th.identity.ID() {
		t.Fatalf("GetToken: %+v %v", got, err)
	}
	missing := uuid.NewString()
	_, err = th.svc.GetToken(ctx, th.actor, missing)
	assertError(t, err, http.StatusNotFound, "Token with ID "+missing+" not found")

	renamedTo := "release"
	renamed, err := th.svc.UpdateToken(ctx, th.actor, created.Token.ID(), &renamedTo)
	if err != nil || *renamed.Token.Name() != "release" {
		t.Fatalf("UpdateToken: %+v %v", renamed, err)
	}

	th.admin.denied[service.IdentityActionEdit] = true
	_, err = th.svc.RevokeToken(ctx, th.actor, created.Token.ID())
	assertError(t, err, http.StatusForbidden, "You are not allowed to edit on identity")
	if token, _ := th.tokens.FindForAuthMethod(ctx, created.Token.ID(), auth.IdentityAuthMethodToken, true); token == nil || th.revocations.Count() != 0 {
		t.Fatal("a refused revoke changed the token")
	}
	delete(th.admin.denied, service.IdentityActionEdit)

	revoked, err := th.svc.RevokeToken(ctx, th.actor, created.Token.ID())
	if err != nil || !revoked.Token.IsRevoked() || th.revocations.Count() != 1 {
		t.Fatalf("RevokeToken: %+v %v markers=%d", revoked, err, th.revocations.Count())
	}
	if _, err := th.accessToken.Renew(ctx, created.AccessToken, ""); err == nil {
		t.Fatal("a revoked token renewed")
	}
	_, err = th.svc.RevokeToken(ctx, th.actor, created.Token.ID())
	assertError(t, err, http.StatusNotFound, "Token with ID "+created.Token.ID()+" not found or already revoked")

	want := []string{"added", "credential-added", "credential-updated", "credential-revoked"}
	if got := th.eventChanges(); !slices.Equal(got, want) {
		t.Fatalf("events: %v, want %v", got, want)
	}
}

func TestTokenAuthCreateTokenRefusesDisabledIdentity(t *testing.T) {
	th := newTokenAuthHarness(t)
	ctx := t.Context()
	th.attach(t)

	stored, _ := th.identities.FindByIDOnPrimary(ctx, th.identity.ID())
	stored.Disable(th.now)
	if err := th.identities.Update(ctx, stored); err != nil {
		t.Fatal(err)
	}
	_, err := th.svc.CreateToken(ctx, th.actor, service.CreateTokenInput{IdentityID: th.identity.ID()})
	assertError(t, err, http.StatusBadRequest, "Machine identity 'ci-runner' is disabled. Enable it before creating a token.")
	listed, _ := th.svc.ListTokens(ctx, th.actor, th.identity.ID(), 0, 20)
	if listed.TotalCount != 0 || len(th.memberships.logins) != 0 {
		t.Fatal("a refused CreateToken issued a token")
	}
}

func eventChange(event eventmodels.Input) string {
	raw, _ := json.Marshal(event.Data)
	var data struct {
		Change string `json:"change"`
	}
	_ = json.Unmarshal(raw, &data)
	return data.Change
}
