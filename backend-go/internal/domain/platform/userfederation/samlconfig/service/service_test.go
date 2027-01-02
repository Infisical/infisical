package service

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	ssomodels "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/store"
	samlconfigtest "github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/testing"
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
	googleEnforced bool
	verifiedDomain bool
}

func (o *fakeOrganizations) FindOrg(_ context.Context, orgID uuid.UUID) (*Org, error) {
	return &Org{Name: "Acme", Settings: ssomodels.Restore(ssomodels.Record{OrgID: orgID, GoogleSsoAuthEnforced: o.googleEnforced})}, nil
}

func (o *fakeOrganizations) HasVerifiedEmailDomain(context.Context, uuid.UUID) (bool, error) {
	return o.verifiedDomain, nil
}

type fakeMethods struct{ active []ssomodels.ActiveMethod }

func (m *fakeMethods) ListActiveMethods(context.Context, uuid.UUID, pgtx.ReadFrom) ([]ssomodels.ActiveMethod, error) {
	return m.active, nil
}

// fakeEnforcement counts how often enforcement was turned off.
type fakeEnforcement struct {
	wasOn bool
	calls int
}

func (e *fakeEnforcement) DisableEnforcement(context.Context, *pgtx.Tx, uuid.UUID) (bool, error) {
	e.calls++
	return e.wasOn, nil
}

// fakeCipher marks ciphertext with a prefix so a test can tell it from plaintext.
type fakeCipher struct{}

func (fakeCipher) Encrypt(_ context.Context, _ uuid.UUID, plaintext []byte) ([]byte, error) {
	return append([]byte("enc:"), plaintext...), nil
}

func (fakeCipher) Decrypt(_ context.Context, _ uuid.UUID, ciphertext []byte) ([]byte, error) {
	return ciphertext[len("enc:"):], nil
}

type fixture struct {
	svc         *Service
	store       *samlconfigtest.FakeStore
	permission  *fakePermission
	license     *fakeLicense
	orgs        *fakeOrganizations
	methods     *fakeMethods
	enforcement *fakeEnforcement
	actor       *auth.Identity
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{
		store:       samlconfigtest.NewFakeStore(),
		permission:  &fakePermission{denied: map[Action]bool{}},
		license:     &fakeLicense{features: map[string]any{"samlSSO": true, "groups": true}},
		orgs:        &fakeOrganizations{verifiedDomain: true},
		methods:     &fakeMethods{},
		enforcement: &fakeEnforcement{wasOn: true},
		actor:       &auth.Identity{OrgID: uuid.New()},
	}
	f.svc = New(t.Context(), slog.New(slog.DiscardHandler), &Deps{
		Store:      f.store,
		Runner:     pgtx.NewInMemoryRunner[store.Store](f.store, f.store.Snapshot),
		Permission: f.permission, License: f.license, Organizations: f.orgs, Methods: f.methods,
		Enforcement: f.enforcement, Cipher: fakeCipher{}, SiteURL: "https://app.example.com",
	})
	return f
}

func (f *fixture) createInput() *CreateInput {
	return &CreateInput{AuthProvider: models.ProviderOkta, IsActive: true, EntryPoint: "https://idp.example.com/sso", Issuer: "issuer", Cert: "cert"}
}

// seed stores a config and marks it as used.
func (f *fixture) seed(t *testing.T, isActive bool) *models.Config {
	t.Helper()
	in := f.createInput()
	in.IsActive = isActive
	result, err := f.svc.CreateConfig(t.Context(), f.actor, in)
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

func ptr[T any](v T) *T { return &v }

func TestGetConfig(t *testing.T) {
	t.Run("returns the decrypted config with the values to enter in the identity provider", func(t *testing.T) {
		f := newFixture(t)
		config := f.seed(t, true)
		view, err := f.svc.GetConfig(t.Context(), f.actor)
		if err != nil {
			t.Fatal(err)
		}
		if view.EntryPoint != "https://idp.example.com/sso" || view.Issuer != "issuer" || view.Cert != "cert" ||
			view.AcsURL != "https://app.example.com/api/v1/sso/saml2/"+config.ID().String() || view.SpEntityID != "https://app.example.com" {
			t.Fatalf("got %+v", view)
		}
	})

	t.Run("answers not found before checking the permission", func(t *testing.T) {
		f := newFixture(t)
		f.permission.denied[ActionRead] = true
		_, err := f.svc.GetConfig(t.Context(), f.actor)
		assertRefused(t, err, http.StatusNotFound, "SAML configuration for organization with ID '"+f.actor.OrgID.String()+"' not found")
	})

	t.Run("refuses an actor who cannot read SSO settings", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, true)
		f.permission.denied[ActionRead] = true
		_, err := f.svc.GetConfig(t.Context(), f.actor)
		assertRefused(t, err, http.StatusForbidden, "")
	})
}

func TestCreateConfig(t *testing.T) {
	t.Run("stores the config encrypted and returns it with the org's name", func(t *testing.T) {
		f := newFixture(t)
		result, err := f.svc.CreateConfig(t.Context(), f.actor, f.createInput())
		if err != nil {
			t.Fatal(err)
		}
		rec := f.stored(t).Record()
		if result.OrganizationName != "Acme" || string(rec.EncryptedSamlEntryPoint) != "enc:https://idp.example.com/sso" ||
			string(rec.EncryptedSamlIssuer) != "enc:issuer" || string(rec.EncryptedSamlCertificate) != "enc:cert" || !rec.IsActive {
			t.Fatalf("got %+v", rec)
		}
	})

	refusals := []struct {
		name    string
		arrange func(f *fixture, in *CreateInput)
		status  int
		message string
	}{
		{"an actor who cannot create SSO settings", func(f *fixture, _ *CreateInput) { f.permission.denied[ActionCreate] = true }, http.StatusForbidden, ""},
		{"an org whose plan has no SAML SSO", func(f *fixture, _ *CreateInput) { f.license.features = map[string]any{} }, http.StatusBadRequest,
			"Failed to create SAML SSO configuration due to plan restriction. Upgrade plan to create SSO configuration."},
		{"an org without a verified email domain", func(f *fixture, _ *CreateInput) { f.orgs.verifiedDomain = false }, http.StatusBadRequest,
			"Verify an email domain for this organization before adding an SSO configuration."},
		{"an active config while Google OAuth is enforced", func(f *fixture, _ *CreateInput) { f.orgs.googleEnforced = true }, http.StatusBadRequest,
			"You cannot enable SAML SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable SAML SSO."},
		{"an active config without a certificate", func(_ *fixture, in *CreateInput) { in.Cert = "" }, http.StatusBadRequest,
			"A certificate is required to activate SAML SSO. Add your identity provider's X.509 certificate and try again."},
		{"an active config while another SSO method is active", func(f *fixture, _ *CreateInput) {
			f.methods.active = []ssomodels.ActiveMethod{{Method: ssomodels.ProviderOIDC}}
		}, http.StatusConflict, "Cannot activate SAML SSO because OIDC SSO is active for this organization. Deactivate OIDC SSO first."},
		{"activating beside another active method before checking the group sync provider", func(f *fixture, in *CreateInput) {
			f.methods.active = []ssomodels.ActiveMethod{{Method: ssomodels.ProviderLDAP}}
			in.EnableGroupSync = true
		}, http.StatusConflict, "Cannot activate SAML SSO because LDAP SSO is active for this organization. Deactivate LDAP SSO first."},
		{"group sync for a provider that sends no groups", func(_ *fixture, in *CreateInput) { in.EnableGroupSync = true }, http.StatusBadRequest,
			"Group sync is not supported for this SAML provider."},
		{"group sync on a plan without groups", func(f *fixture, in *CreateInput) {
			f.license.features = map[string]any{"samlSSO": true}
			in.AuthProvider, in.EnableGroupSync = models.ProviderGoogle, true
		}, http.StatusBadRequest, "Failed to enable SAML group sync due to plan restriction. Upgrade plan to enable group sync."},
	}
	for _, tc := range refusals {
		t.Run("refuses "+tc.name, func(t *testing.T) {
			f := newFixture(t)
			in := f.createInput()
			tc.arrange(f, in)
			_, err := f.svc.CreateConfig(t.Context(), f.actor, in)
			assertRefused(t, err, tc.status, tc.message)
			if f.stored(t) != nil {
				t.Fatal("a refused create stored a config")
			}
		})
	}

	t.Run("an inactive draft skips the activation checks", func(t *testing.T) {
		f := newFixture(t)
		f.orgs.googleEnforced = true
		f.methods.active = []ssomodels.ActiveMethod{{Method: ssomodels.ProviderOIDC}}
		in := f.createInput()
		in.IsActive, in.Cert = false, ""
		if _, err := f.svc.CreateConfig(t.Context(), f.actor, in); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("refuses a second config for the org", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, false)
		_, err := f.svc.CreateConfig(t.Context(), f.actor, f.createInput())
		assertRefused(t, err, http.StatusConflict, "")
	})
}

func TestUpdateConfig(t *testing.T) {
	t.Run("turns enforcement and SCIM off when the active config's connection changes", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, true)
		result, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{Issuer: ptr("other")})
		if err != nil {
			t.Fatal(err)
		}
		stored := f.stored(t)
		if !result.SsoEnforcementDisabled || f.enforcement.calls != 1 || stored.HasBeenUsed() ||
			string(stored.Record().EncryptedSamlIssuer) != "enc:other" {
			t.Fatalf("disabled = %v, calls = %d, record = %+v", result.SsoEnforcementDisabled, f.enforcement.calls, stored.Record())
		}
	})

	t.Run("leaves enforcement on when only the MFA settings change or a secret is sent unchanged", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, true)
		result, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{
			Issuer:             ptr("issuer"),
			MfaSignalAttribute: models.NullableString{Set: true, Value: ptr("amr")},
			MfaAuthnContexts:   models.NullableStrings{Set: true, Value: []string{"mfa"}},
		})
		if err != nil {
			t.Fatal(err)
		}
		stored := f.stored(t)
		if result.SsoEnforcementDisabled || f.enforcement.calls != 0 || !stored.HasBeenUsed() || *stored.Record().MfaSignalAttribute != "amr" {
			t.Fatalf("disabled = %v, calls = %d, record = %+v", result.SsoEnforcementDisabled, f.enforcement.calls, stored.Record())
		}
	})

	t.Run("answers not found for an org without a config", func(t *testing.T) {
		f := newFixture(t)
		_, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{IsActive: ptr(true)})
		assertRefused(t, err, http.StatusNotFound, "SAML configuration for organization with ID '"+f.actor.OrgID.String()+"' not found")
	})

	refusals := []struct {
		name    string
		active  bool
		arrange func(f *fixture)
		in      *UpdateInput
		status  int
		message string
	}{
		{"an actor who cannot edit SSO settings", true, func(f *fixture) { f.permission.denied[ActionEdit] = true }, &UpdateInput{Issuer: ptr("other")}, http.StatusForbidden, ""},
		{"an org whose plan has no SAML SSO", true, func(f *fixture) { f.license.features = map[string]any{} }, &UpdateInput{Issuer: ptr("other")}, http.StatusBadRequest,
			"Failed to update SAML SSO configuration due to plan restriction. Upgrade plan to update SSO configuration."},
		{"activating while Google OAuth is enforced", false, func(f *fixture) { f.orgs.googleEnforced = true }, &UpdateInput{IsActive: ptr(true)}, http.StatusBadRequest,
			"You cannot enable SAML SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable SAML SSO."},
		{"activating while another SSO method is active", false, func(f *fixture) {
			f.methods.active = []ssomodels.ActiveMethod{{Method: ssomodels.ProviderLDAP}}
		}, &UpdateInput{IsActive: ptr(true)}, http.StatusConflict,
			"Cannot activate SAML SSO because LDAP SSO is active for this organization. Deactivate LDAP SSO first."},
		{"clearing the certificate of an active config", true, func(*fixture) {}, &UpdateInput{Cert: ptr("")}, http.StatusBadRequest,
			"A certificate is required to activate SAML SSO. Add your identity provider's X.509 certificate and try again."},
		{"group sync for a provider that sends no groups", true, func(*fixture) {}, &UpdateInput{EnableGroupSync: ptr(true)}, http.StatusBadRequest,
			"Group sync is not supported for this SAML provider."},
		{"group sync on a plan without groups", true, func(f *fixture) { f.license.features = map[string]any{"samlSSO": true} },
			&UpdateInput{AuthProvider: ptr(models.ProviderGoogle), EnableGroupSync: ptr(true)}, http.StatusBadRequest,
			"Failed to enable SAML group sync due to plan restriction. Upgrade plan to enable group sync."},
	}
	for _, tc := range refusals {
		t.Run("refuses "+tc.name, func(t *testing.T) {
			f := newFixture(t)
			before := f.seed(t, tc.active).Record()
			tc.arrange(f)
			_, err := f.svc.UpdateConfig(t.Context(), f.actor, tc.in)
			assertRefused(t, err, tc.status, tc.message)
			after := f.stored(t).Record()
			if after.IsActive != before.IsActive || after.AuthProvider != before.AuthProvider || after.EnableGroupSync != before.EnableGroupSync ||
				string(after.EncryptedSamlIssuer) != string(before.EncryptedSamlIssuer) ||
				string(after.EncryptedSamlCertificate) != string(before.EncryptedSamlCertificate) || after.LastUsed == nil {
				t.Fatalf("a refused update changed the config: %+v", after)
			}
			if f.enforcement.calls != 0 {
				t.Fatal("a refused update turned enforcement off")
			}
		})
	}
}

func TestDeleteConfig(t *testing.T) {
	t.Run("turns enforcement off when the deleted config was active", func(t *testing.T) {
		f := newFixture(t)
		config := f.seed(t, true)
		result, err := f.svc.DeleteConfig(t.Context(), f.actor)
		if err != nil {
			t.Fatal(err)
		}
		if result.Config.ID() != config.ID() || result.OrganizationName != "Acme" || f.enforcement.calls != 1 || f.stored(t) != nil {
			t.Fatalf("calls = %d, stored = %v", f.enforcement.calls, f.stored(t))
		}
	})

	t.Run("leaves another method's enforcement when the deleted config was inactive", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, false)
		if _, err := f.svc.DeleteConfig(t.Context(), f.actor); err != nil {
			t.Fatal(err)
		}
		if f.enforcement.calls != 0 || f.stored(t) != nil {
			t.Fatalf("calls = %d", f.enforcement.calls)
		}
	})

	t.Run("answers not found for an org without a config", func(t *testing.T) {
		f := newFixture(t)
		_, err := f.svc.DeleteConfig(t.Context(), f.actor)
		assertRefused(t, err, http.StatusNotFound, "")
	})

	t.Run("refuses an actor who cannot delete SSO settings", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, true)
		f.permission.denied[ActionDelete] = true
		_, err := f.svc.DeleteConfig(t.Context(), f.actor)
		assertRefused(t, err, http.StatusForbidden, "")
		if f.stored(t) == nil || f.enforcement.calls != 0 {
			t.Fatal("a refused delete changed state")
		}
	})
}
