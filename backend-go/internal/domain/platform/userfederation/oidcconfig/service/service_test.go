package service

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/store"
	oidcconfigtest "github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/testing"
	ssomodels "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakePermission struct{ denied map[Action]bool }

func (p *fakePermission) AssertSso(_ context.Context, _ *auth.Identity, action Action) error {
	if p.denied[action] {
		return errutil.Forbidden("not allowed").WithName("PermissionDenied")
	}
	return nil
}

type fakeLicense struct{ features map[string]any }

func (l *fakeLicense) GetPlan(context.Context, uuid.UUID) *licensemodels.Plan {
	plan, err := licensemodels.RestorePlan(l.features)
	if err != nil {
		panic(err)
	}
	return plan
}

type fakeOrganizations struct {
	missing        bool
	googleEnforced bool
	trustSsoEmails bool
	verifiedDomain bool
}

func (o *fakeOrganizations) FindOrg(_ context.Context, orgID uuid.UUID) (*Org, error) {
	if o.missing {
		return nil, nil
	}
	return &Org{Name: "Acme", Settings: ssomodels.Restore(ssomodels.Record{
		OrgID: orgID, GoogleSsoAuthEnforced: o.googleEnforced, TrustSsoEmails: o.trustSsoEmails,
	})}, nil
}

func (o *fakeOrganizations) HasVerifiedEmailDomain(context.Context, uuid.UUID) (bool, error) {
	return o.verifiedDomain, nil
}

type fakeMethods struct{ active []ssomodels.ActiveMethod }

func (m *fakeMethods) ListActiveMethods(context.Context, uuid.UUID, pgtx.ReadFrom) ([]ssomodels.ActiveMethod, error) {
	return m.active, nil
}

// fakeEnforcement counts how often enforcement was turned off.
type fakeEnforcement struct{ calls int }

func (e *fakeEnforcement) DisableEnforcement(context.Context, *pgtx.Tx, uuid.UUID) (bool, error) {
	e.calls++
	return true, nil
}

// fakeCipher marks ciphertext with a prefix so a test can tell it from plaintext.
type fakeCipher struct{}

func (fakeCipher) Encrypt(_ context.Context, _ uuid.UUID, plaintext []byte) ([]byte, error) {
	return append([]byte("enc:"), plaintext...), nil
}

func (fakeCipher) Decrypt(_ context.Context, _ uuid.UUID, ciphertext []byte) ([]byte, error) {
	return ciphertext[len("enc:"):], nil
}

// fakeURLs refuses the listed URLs and records every URL it was asked about.
type fakeURLs struct {
	refused []string
	checked []string
}

func (u *fakeURLs) AssertURLAllowed(_ context.Context, url string) error {
	u.checked = append(u.checked, url)
	if slices.Contains(u.refused, url) {
		return errutil.BadRequest("Local IPs not allowed as URL")
	}
	return nil
}

type fakeSMTP struct{ down bool }

func (s *fakeSMTP) Verify(context.Context) bool { return !s.down }

type fixture struct {
	deps        *Deps
	svc         *Service
	store       *oidcconfigtest.FakeStore
	permission  *fakePermission
	license     *fakeLicense
	orgs        *fakeOrganizations
	methods     *fakeMethods
	enforcement *fakeEnforcement
	urls        *fakeURLs
	smtp        *fakeSMTP
	actor       *auth.Identity
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{
		store:       oidcconfigtest.NewFakeStore(),
		permission:  &fakePermission{denied: map[Action]bool{}},
		license:     &fakeLicense{features: map[string]any{"oidcSSO": true}},
		orgs:        &fakeOrganizations{verifiedDomain: true},
		methods:     &fakeMethods{},
		enforcement: &fakeEnforcement{},
		urls:        &fakeURLs{},
		smtp:        &fakeSMTP{},
		actor:       &auth.Identity{OrgID: uuid.New()},
	}
	f.deps = &Deps{
		Store:      f.store,
		Runner:     pgtx.NewInMemoryRunner[store.Store](f.store, f.store.Snapshot),
		Permission: f.permission, License: f.license, Organizations: f.orgs, Methods: f.methods,
		Enforcement: f.enforcement, Cipher: fakeCipher{}, URLs: f.urls, SMTP: f.smtp,
	}
	f.svc = New(t.Context(), slog.New(slog.DiscardHandler), f.deps)
	return f
}

func ptr[T any](v T) *T { return &v }

const discoveryURL = "https://idp.example.com"

func createInput(isActive bool) *CreateInput {
	return &CreateInput{
		Settings: models.Settings{
			ConfigurationType: models.ConfigurationDiscoveryURL, DiscoveryURL: ptr(discoveryURL), IsActive: isActive,
			AllowedEmailDomains: ptr("example.com"),
		},
		ClientID: "client-id", ClientSecret: "client-secret",
	}
}

// seed stores a config and marks it as used.
func (f *fixture) seed(t *testing.T, isActive bool) *models.Config {
	t.Helper()
	result, err := f.svc.CreateConfig(t.Context(), f.actor, createInput(isActive))
	if err != nil {
		t.Fatal(err)
	}
	result.Config.RecordUse(time.Now())
	if err := f.store.SaveLastUsed(t.Context(), result.Config); err != nil {
		t.Fatal(err)
	}
	return f.stored(t)
}

func (f *fixture) stored(t *testing.T) *models.Config {
	t.Helper()
	config, err := f.store.FindByOrgID(t.Context(), f.actor.OrgID, pgtx.Primary)
	if err != nil {
		t.Fatal(err)
	}
	return config
}

func assertRefused(t *testing.T, err error, status int, message string) {
	t.Helper()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != status || (message != "" && appErr.Message != message) {
		t.Fatalf("got %v, want %d %q", err, status, message)
	}
}

func TestCreateConfig(t *testing.T) {
	t.Run("stores the credentials encrypted and answers with the org name", func(t *testing.T) {
		f := newFixture(t)
		result, err := f.svc.CreateConfig(t.Context(), f.actor, createInput(true))
		if err != nil {
			t.Fatal(err)
		}
		rec := f.stored(t).Record()
		if result.OrganizationName != "Acme" || string(rec.EncryptedOidcClientID) != "enc:client-id" ||
			string(rec.EncryptedOidcClientSecret) != "enc:client-secret" || !rec.IsActive || rec.JwtSignatureAlgorithm != "RS256" {
			t.Fatalf("got %+v", rec)
		}
		if !slices.Equal(f.urls.checked, []string{discoveryURL}) {
			t.Fatalf("checked %v", f.urls.checked)
		}
	})

	smtpDown := "Cannot enable OIDC while the instance can't send email: new members signing in through OIDC are sent a verification code. Fix the instance's SMTP settings, or turn on Skip email verification under SSO & Provisioning > SSO."
	refusals := []struct {
		name    string
		arrange func(f *fixture)
		status  int
		message string
	}{
		{"a missing org", func(f *fixture) {
			f.orgs.missing = true
			f.license.features = map[string]any{}
			f.permission.denied[ActionCreate] = true
		},
			http.StatusNotFound, ""},
		{"a plan without OIDC, before the permission", func(f *fixture) { f.license.features = map[string]any{}; f.permission.denied[ActionCreate] = true },
			http.StatusBadRequest, createPlanRestriction},
		{"an actor who may not create SSO", func(f *fixture) { f.permission.denied[ActionCreate] = true; f.orgs.verifiedDomain = false },
			http.StatusForbidden, ""},
		{"an org with no verified email domain", func(f *fixture) { f.orgs.verifiedDomain = false; f.orgs.googleEnforced = true },
			http.StatusBadRequest, "Verify an email domain for this organization before adding an SSO configuration."},
		{"Google SSO enforced", func(f *fixture) {
			f.orgs.googleEnforced = true
			f.methods.active = []ssomodels.ActiveMethod{{Method: ssomodels.ProviderSAML}}
		}, http.StatusBadRequest, ""},
		{"another active method, before the URL check", func(f *fixture) {
			f.methods.active = []ssomodels.ActiveMethod{{Method: ssomodels.ProviderLDAP}}
			f.urls.refused = []string{discoveryURL}
		}, http.StatusConflict, "Cannot activate OIDC SSO because LDAP SSO is active for this organization. Deactivate LDAP SSO first."},
		{"a discovery URL on a private address, before SMTP", func(f *fixture) { f.urls.refused = []string{discoveryURL}; f.smtp.down = true },
			http.StatusBadRequest, "Local IPs not allowed as URL"},
		{"an instance that cannot send verification codes", func(f *fixture) { f.smtp.down = true }, http.StatusBadRequest, smtpDown},
		{"broken SMTP on Infisical Cloud, whatever the org trusts", func(f *fixture) {
			f.smtp.down, f.orgs.trustSsoEmails, f.deps.IsCloud = true, true, true
		}, http.StatusBadRequest, "Cannot enable OIDC when there are issues with the instance's SMTP configuration. Verify the instance's SMTP settings and try again."},
	}
	for _, tc := range refusals {
		t.Run("refuses "+tc.name+" and stores nothing", func(t *testing.T) {
			f := newFixture(t)
			tc.arrange(f)
			_, err := f.svc.CreateConfig(t.Context(), f.actor, createInput(true))
			assertRefused(t, err, tc.status, tc.message)
			if f.stored(t) != nil {
				t.Fatal("a refused create stored a config")
			}
		})
	}

	t.Run("broken SMTP does not block an inactive config or an org that trusts SSO emails", func(t *testing.T) {
		f := newFixture(t)
		f.smtp.down = true
		if _, err := f.svc.CreateConfig(t.Context(), f.actor, createInput(false)); err != nil {
			t.Fatal(err)
		}
		f = newFixture(t)
		f.smtp.down, f.orgs.trustSsoEmails = true, true
		if _, err := f.svc.CreateConfig(t.Context(), f.actor, createInput(true)); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("an inactive config ignores Google SSO and other active methods", func(t *testing.T) {
		f := newFixture(t)
		f.orgs.googleEnforced = true
		f.methods.active = []ssomodels.ActiveMethod{{Method: ssomodels.ProviderSAML}}
		if _, err := f.svc.CreateConfig(t.Context(), f.actor, createInput(false)); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("refuses a second config and keeps the first", func(t *testing.T) {
		f := newFixture(t)
		first := f.seed(t, true)
		_, err := f.svc.CreateConfig(t.Context(), f.actor, createInput(false))
		assertRefused(t, err, http.StatusConflict, "")
		if got := f.stored(t); got.ID() != first.ID() || !got.IsActive() {
			t.Fatal("the first config changed")
		}
	})
}

func TestUpdateConfig(t *testing.T) {
	t.Run("a changed connection of an active config clears its last use and turns enforcement off", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, true)
		result, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{ClientSecret: ptr("rotated")})
		if err != nil {
			t.Fatal(err)
		}
		rec := f.stored(t).Record()
		if !result.SsoEnforcementDisabled || f.enforcement.calls != 1 || rec.LastUsed != nil || string(rec.EncryptedOidcClientSecret) != "enc:rotated" {
			t.Fatalf("got %+v, enforcement calls %d", rec, f.enforcement.calls)
		}
	})

	t.Run("the same credentials and claim settings keep the last use and enforcement", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, true)
		result, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{
			ClientID: ptr("client-id"), ClientSecret: ptr("client-secret"),
			Patch: models.Patch{GroupsClaimName: ptr("roles"), ManageGroupMemberships: ptr(true)},
		})
		if err != nil {
			t.Fatal(err)
		}
		stored := f.stored(t)
		if result.SsoEnforcementDisabled || f.enforcement.calls != 0 || !stored.HasBeenUsed() || stored.GroupsClaim() != "roles" {
			t.Fatalf("got %+v", stored.Record())
		}
	})

	t.Run("a changed connection of an inactive config leaves enforcement alone", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, false)
		result, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{Patch: models.Patch{DiscoveryURL: ptr("https://other.example.com")}})
		if err != nil || result.SsoEnforcementDisabled || f.enforcement.calls != 0 || f.stored(t).HasBeenUsed() {
			t.Fatalf("got %+v, %v", result, err)
		}
	})

	activate := &UpdateInput{Patch: models.Patch{IsActive: ptr(true)}}
	refusals := []struct {
		name    string
		active  bool
		arrange func(f *fixture)
		in      *UpdateInput
		status  int
		message string
	}{
		{"a plan without OIDC, before the permission", true, func(f *fixture) { f.license.features = map[string]any{}; f.permission.denied[ActionEdit] = true },
			activate, http.StatusBadRequest, updatePlanRestriction},
		{"an actor who may not edit SSO", true, func(f *fixture) { f.permission.denied[ActionEdit] = true }, activate, http.StatusForbidden, ""},
		{"activating while Google SSO is enforced", false, func(f *fixture) { f.orgs.googleEnforced = true }, activate, http.StatusBadRequest, ""},
		{"activating beside active SAML", false, func(f *fixture) { f.methods.active = []ssomodels.ActiveMethod{{Method: ssomodels.ProviderSAML}} },
			activate, http.StatusConflict, "Cannot activate OIDC SSO because SAML SSO is active for this organization. Deactivate SAML SSO first."},
		{"a token endpoint on a private address", true, func(f *fixture) { f.urls.refused = []string{"http://10.0.0.1/token"} },
			&UpdateInput{Patch: models.Patch{TokenEndpoint: ptr("http://10.0.0.1/token")}}, http.StatusBadRequest, "Local IPs not allowed as URL"},
		{"activating while the instance cannot send email", false, func(f *fixture) { f.smtp.down = true }, activate, http.StatusBadRequest, ""},
	}
	for _, tc := range refusals {
		t.Run("refuses "+tc.name+" and changes nothing", func(t *testing.T) {
			f := newFixture(t)
			before := f.seed(t, tc.active).Record()
			tc.arrange(f)
			_, err := f.svc.UpdateConfig(t.Context(), f.actor, tc.in)
			assertRefused(t, err, tc.status, tc.message)
			after := f.stored(t).Record()
			if after.IsActive != before.IsActive || after.LastUsed == nil || after.TokenEndpoint != nil || f.enforcement.calls != 0 {
				t.Fatalf("a refused update changed the config: %+v", after)
			}
		})
	}

	t.Run("broken SMTP does not block editing a config that already sends codes", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, true)
		f.smtp.down = true
		if _, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{Patch: models.Patch{MfaClaimName: ptr("acr")}}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("an active config stays editable beside another active method", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, true)
		f.methods.active = []ssomodels.ActiveMethod{{Method: ssomodels.ProviderSAML}}
		if _, err := f.svc.UpdateConfig(t.Context(), f.actor, activate); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("answers not found without a config", func(t *testing.T) {
		f := newFixture(t)
		_, err := f.svc.UpdateConfig(t.Context(), f.actor, activate)
		assertRefused(t, err, http.StatusNotFound, "OIDC configuration for organization with ID '"+f.actor.OrgID.String()+"' not found")
	})
}

func TestDeleteConfig(t *testing.T) {
	t.Run("deleting the active config turns enforcement off", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, true)
		result, err := f.svc.DeleteConfig(t.Context(), f.actor)
		if err != nil || result.OrganizationName != "Acme" || f.enforcement.calls != 1 || f.stored(t) != nil {
			t.Fatalf("got %+v, %v", result, err)
		}
	})

	t.Run("deleting an inactive config leaves enforcement alone", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, false)
		if _, err := f.svc.DeleteConfig(t.Context(), f.actor); err != nil || f.enforcement.calls != 0 {
			t.Fatalf("enforcement calls %d, %v", f.enforcement.calls, err)
		}
	})

	t.Run("refuses an actor who may not delete SSO and keeps the config", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, true)
		f.permission.denied[ActionDelete] = true
		_, err := f.svc.DeleteConfig(t.Context(), f.actor)
		assertRefused(t, err, http.StatusForbidden, "")
		if f.stored(t) == nil || f.enforcement.calls != 0 {
			t.Fatal("a refused delete changed state")
		}
	})

	t.Run("a deleted org's config answers with an empty name", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, false)
		f.orgs.missing = true
		if result, err := f.svc.DeleteConfig(t.Context(), f.actor); err != nil || result.OrganizationName != "" {
			t.Fatalf("got %+v, %v", result, err)
		}
	})
}

func TestGetConfig(t *testing.T) {
	f := newFixture(t)
	_, err := f.svc.GetConfig(t.Context(), f.actor)
	assertRefused(t, err, http.StatusNotFound, "Failed to find OIDC SSO data")

	f.seed(t, true)
	view, err := f.svc.GetConfig(t.Context(), f.actor)
	if err != nil || view.ClientID != "client-id" || view.ClientSecret != "client-secret" || *view.Record.DiscoveryURL != discoveryURL {
		t.Fatalf("got %+v, %v", view, err)
	}

	f.permission.denied[ActionRead] = true
	_, err = f.svc.GetConfig(t.Context(), f.actor)
	assertRefused(t, err, http.StatusForbidden, "")
}

func TestReadsForOtherDomains(t *testing.T) {
	f := newFixture(t)
	ctx, orgID := t.Context(), f.actor.OrgID

	blocker, err := f.svc.FindSubjectTokenVerificationBlocker(ctx, orgID)
	if err != nil || blocker != noConfigForTokenExchange {
		t.Fatalf("got %q, %v", blocker, err)
	}
	if refused, err := f.svc.FindEmailsRefusedByOidc(ctx, orgID, []string{"a@other.com"}); err != nil || refused != nil {
		t.Fatalf("no config refused %v, %v", refused, err)
	}

	f.seed(t, false)
	if blocker, _ = f.svc.FindSubjectTokenVerificationBlocker(ctx, orgID); blocker != disabledForTokenExchange {
		t.Fatalf("got %q", blocker)
	}
	if refused, _ := f.svc.FindEmailsRefusedByOidc(ctx, orgID, []string{"a@other.com"}); refused != nil {
		t.Fatalf("an inactive config refused %v", refused)
	}

	if _, err := f.svc.UpdateConfig(ctx, f.actor, &UpdateInput{Patch: models.Patch{IsActive: ptr(true), ManageGroupMemberships: ptr(true)}}); err != nil {
		t.Fatal(err)
	}
	if blocker, _ = f.svc.FindSubjectTokenVerificationBlocker(ctx, orgID); blocker != "" {
		t.Fatalf("got %q", blocker)
	}
	refused, _ := f.svc.FindEmailsRefusedByOidc(ctx, orgID, []string{"a@example.com", "b@other.com"})
	if !slices.Equal(refused, []string{"b@other.com"}) {
		t.Fatalf("refused %v", refused)
	}
	if manages, err := f.svc.ManagesGroupMemberships(ctx, orgID); err != nil || !manages {
		t.Fatalf("got %v, %v", manages, err)
	}
}
