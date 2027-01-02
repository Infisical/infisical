package service_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/service"
	orgssosettingstest "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var usedAt = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

type fakePermission struct{ allowed map[service.Access]bool }

func (p fakePermission) AssertRootOrg(_ context.Context, _ *auth.Identity, _ uuid.UUID, access service.Access) error {
	if !p.allowed[access] {
		return errutil.Forbidden("You are not allowed to %s", access).WithName("PermissionDenied")
	}
	return nil
}

type fakeLicense struct {
	plan   service.Plan
	before func()
}

func (l *fakeLicense) GetPlan(context.Context, uuid.UUID) (*service.Plan, error) {
	if l.before != nil {
		l.before()
	}
	plan := l.plan
	return &plan, nil
}

type fakeMethods struct{ active []models.ActiveMethod }

func (m *fakeMethods) ListActiveMethods(context.Context, uuid.UUID, pgtx.ReadFrom) ([]models.ActiveMethod, error) {
	return m.active, nil
}

type fakeSMTP struct{ connected bool }

func (s *fakeSMTP) Verify(context.Context) bool { return s.connected }

type fixture struct {
	svc     *service.Service
	store   *orgssosettingstest.FakeStore
	license *fakeLicense
	methods *fakeMethods
	smtp    *fakeSMTP
	actor   *auth.Identity
	orgID   uuid.UUID
}

type option func(*service.Deps, *models.Record)

func withOrg(change func(*models.Record)) option {
	return func(_ *service.Deps, rec *models.Record) { change(rec) }
}

func withAccess(access ...service.Access) option {
	return func(deps *service.Deps, _ *models.Record) {
		allowed := map[service.Access]bool{}
		for _, a := range access {
			allowed[a] = true
		}
		deps.Permission = fakePermission{allowed}
	}
}

func onCloud(deps *service.Deps, _ *models.Record) { deps.IsCloud = true }

func setup(t *testing.T, opts ...option) *fixture {
	t.Helper()
	store := orgssosettingstest.NewFakeStore()
	f := &fixture{
		store: store, orgID: uuid.New(),
		license: &fakeLicense{plan: service.Plan{SamlSSO: true, OidcSSO: true, EnforceGoogleSSO: true, EnforceMFA: true, SCIM: true}},
		methods: &fakeMethods{}, smtp: &fakeSMTP{connected: true},
	}
	f.actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: f.orgID, RootOrgID: f.orgID}
	deps := &service.Deps{
		Store:      store,
		Runner:     pgtx.NewInMemoryRunner(service.Stores{Settings: store}, store.Snapshot),
		Permission: fakePermission{map[service.Access]bool{service.AccessReadSso: true, service.AccessEditSso: true, service.AccessEditScim: true}},
		License:    f.license, Methods: f.methods, SMTP: f.smtp,
		Now: func() time.Time { return usedAt },
	}
	rec := models.Record{OrgID: f.orgID, SsoMfaTrust: models.MFATrustNone}
	for _, opt := range opts {
		opt(deps, &rec)
	}
	store.Put(rec)
	f.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), deps)
	return f
}

func (f *fixture) stored(t *testing.T) models.Record {
	t.Helper()
	settings, err := f.store.FindByOrgID(t.Context(), f.orgID, pgtx.Primary)
	if err != nil || settings == nil {
		t.Fatalf("stored settings: %+v %v", settings, err)
	}
	return settings.Record()
}

func ptr[T any](v T) *T { return &v }

func assertRefused(t *testing.T, err error, status int, message string) {
	t.Helper()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) {
		t.Fatalf("got %v, want an errutil.Error with status %d", err, status)
	}
	if appErr.Status != status || (message != "" && appErr.Message != message) {
		t.Fatalf("got %d %q, want %d %q", appErr.Status, appErr.Message, status, message)
	}
}

func TestGetSettings(t *testing.T) {
	t.Run("returns the org's sign-in settings", func(t *testing.T) {
		f := setup(t, withOrg(func(r *models.Record) {
			r.AuthEnforced, r.BypassOrgAuthEnabled, r.SsoMfaTrust, r.TrustSsoEmails = true, true, models.MFATrustSignal, true
		}))
		view, err := f.svc.GetSettings(t.Context(), f.actor)
		if err != nil {
			t.Fatal(err)
		}
		want := service.View{OrgID: f.orgID, AuthEnforced: true, BypassOrgAuthEnabled: true, SsoMfaTrust: models.MFATrustSignal, TrustSsoEmails: true}
		if *view != want {
			t.Fatalf("got %+v, want %+v", *view, want)
		}
	})

	t.Run("reports the IdP's emails as untrusted on Infisical Cloud whatever is stored", func(t *testing.T) {
		f := setup(t, onCloud, withOrg(func(r *models.Record) { r.TrustSsoEmails = true }))
		view, err := f.svc.GetSettings(t.Context(), f.actor)
		if err != nil || view.TrustSsoEmails {
			t.Fatalf("got %+v %v", view, err)
		}
	})

	t.Run("refuses an actor without sso:read", func(t *testing.T) {
		f := setup(t, withAccess(service.AccessEditScim))
		_, err := f.svc.GetSettings(t.Context(), f.actor)
		assertRefused(t, err, http.StatusForbidden, "")
	})

	t.Run("reports an org that no longer exists", func(t *testing.T) {
		f := setup(t)
		gone := *f.actor
		gone.OrgID = uuid.New()
		_, err := f.svc.GetSettings(t.Context(), &gone)
		assertRefused(t, err, http.StatusNotFound, "Organization with ID '"+gone.OrgID.String()+"' not found")
	})
}

func TestUpdateSignInSettings(t *testing.T) {
	t.Run("enforces SSO once the active SAML config was signed in through", func(t *testing.T) {
		f := setup(t)
		f.methods.active = []models.ActiveMethod{{Method: models.ProviderSAML, LastUsed: &usedAt}}
		view, err := f.svc.UpdateSignInSettings(t.Context(), f.actor, models.SignInChange{AuthEnforced: ptr(true), SsoMfaTrust: ptr(models.MFATrustAlways)})
		if err != nil || !view.AuthEnforced || view.SsoMfaTrust != models.MFATrustAlways {
			t.Fatalf("got %+v %v", view, err)
		}
		if !f.stored(t).AuthEnforced {
			t.Fatal("enforcement was not saved")
		}
	})

	rejections := []struct {
		name    string
		opts    []option
		arrange func(*fixture)
		change  models.SignInChange
		status  int
		message string
	}{
		{
			name:    "refuses to enforce SSO through a config nobody signed in with",
			arrange: func(f *fixture) { f.methods.active = []models.ActiveMethod{{Method: models.ProviderOIDC}} },
			change:  models.SignInChange{AuthEnforced: ptr(true)}, status: http.StatusBadRequest,
			message: "To apply the new OIDC auth enforcement, please log in via OIDC at least once. This step is required to enforce OIDC-based authentication.",
		},
		{
			name:   "refuses to enforce SSO with no active config",
			change: models.SignInChange{AuthEnforced: ptr(true)}, status: http.StatusBadRequest,
			message: "Cannot enforce SSO because the organization has no active SAML, OIDC or LDAP configuration.",
		},
		{
			name: "refuses Google SSO enforcement while LDAP is active",
			opts: []option{withOrg(func(r *models.Record) { r.GoogleSsoAuthLastUsed = &usedAt })},
			arrange: func(f *fixture) {
				f.methods.active = []models.ActiveMethod{{Method: models.ProviderLDAP, LastUsed: &usedAt}}
			},
			change: models.SignInChange{GoogleSsoAuthEnforced: ptr(true)}, status: http.StatusBadRequest,
			message: "Cannot enable Google OAuth enforcement while LDAP SSO is configured. Disable LDAP SSO to enforce Google OAuth.",
		},
		{
			name:   "refuses Google SSO enforcement before anyone signed in with Google",
			change: models.SignInChange{GoogleSsoAuthEnforced: ptr(true)}, status: http.StatusBadRequest,
			message: "Google SSO auth enforcement cannot be enabled because Google SSO has not been used yet. Please log in via Google SSO at least once before enforcing it for your organization.",
		},
		{
			name:    "refuses enforcing SSO on a plan with no SSO method",
			arrange: func(f *fixture) { f.license.plan = service.Plan{} },
			change:  models.SignInChange{AuthEnforced: ptr(true)}, status: http.StatusBadRequest,
			message: "Failed to enforce SSO due to plan restriction. Upgrade plan to enforce SSO.",
		},
		{
			name:    "refuses enforcing Google SSO on a plan without it",
			arrange: func(f *fixture) { f.license.plan = service.Plan{} },
			change:  models.SignInChange{GoogleSsoAuthEnforced: ptr(true)}, status: http.StatusBadRequest,
			message: "Failed to enforce Google SSO due to plan restriction. Upgrade plan to enforce Google SSO.",
		},
		{
			name:    "refuses trusting the IdP's MFA on a plan without MFA enforcement",
			arrange: func(f *fixture) { f.license.plan = service.Plan{} },
			change:  models.SignInChange{SsoMfaTrust: ptr(models.MFATrustSignal)}, status: http.StatusBadRequest,
			message: "Failed to update MFA for SSO logins due to plan restriction. Upgrade plan to trust identity provider MFA.",
		},
		{
			name:   "refuses an actor without sso:edit",
			opts:   []option{withAccess(service.AccessReadSso)},
			change: models.SignInChange{BypassOrgAuthEnabled: ptr(true)}, status: http.StatusForbidden,
		},
		{
			name:   "refuses trusting the IdP's emails on Infisical Cloud",
			opts:   []option{onCloud},
			change: models.SignInChange{TrustSsoEmails: ptr(true)}, status: http.StatusBadRequest,
			message: "Skip email verification isn't available on Infisical Cloud. Enforce SSO for your verified email domains instead, which also skips email verification.",
		},
		{
			name: "refuses to stop trusting the IdP's emails while OIDC is active and the instance can't send email",
			opts: []option{withOrg(func(r *models.Record) { r.TrustSsoEmails = true })},
			arrange: func(f *fixture) {
				f.methods.active = []models.ActiveMethod{{Method: models.ProviderOIDC, LastUsed: &usedAt}}
				f.smtp.connected = false
			},
			change: models.SignInChange{TrustSsoEmails: ptr(false)}, status: http.StatusBadRequest,
			message: "Cannot turn off Skip email verification while the instance can't send email: new members signing in through OIDC would be sent a verification code. Fix the instance's SMTP settings and try again.",
		},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			f := setup(t, tc.opts...)
			if tc.arrange != nil {
				tc.arrange(f)
			}
			before := f.stored(t)
			_, err := f.svc.UpdateSignInSettings(t.Context(), f.actor, tc.change)
			assertRefused(t, err, tc.status, tc.message)
			if after := f.stored(t); after != before {
				t.Fatalf("settings changed: %+v -> %+v", before, after)
			}
		})
	}

	t.Run("lets an org whose plan has only LDAP enforce SSO", func(t *testing.T) {
		f := setup(t)
		f.license.plan = service.Plan{LDAP: true}
		f.methods.active = []models.ActiveMethod{{Method: models.ProviderLDAP, LastUsed: &usedAt}}
		view, err := f.svc.UpdateSignInSettings(t.Context(), f.actor, models.SignInChange{AuthEnforced: ptr(true)})
		if err != nil || !view.AuthEnforced {
			t.Fatalf("got %+v %v", view, err)
		}
	})

	t.Run("lets a downgraded org turn its settings off", func(t *testing.T) {
		f := setup(t, withOrg(func(r *models.Record) { r.AuthEnforced, r.SsoMfaTrust = true, models.MFATrustAlways }))
		f.license.plan = service.Plan{}
		view, err := f.svc.UpdateSignInSettings(t.Context(), f.actor, models.SignInChange{
			AuthEnforced: ptr(false), GoogleSsoAuthEnforced: ptr(false), SsoMfaTrust: ptr(models.MFATrustNone),
		})
		if err != nil || view.AuthEnforced || view.SsoMfaTrust != models.MFATrustNone {
			t.Fatalf("got %+v %v", view, err)
		}
	})

	t.Run("trusts the IdP's emails on a self-hosted instance", func(t *testing.T) {
		f := setup(t)
		view, err := f.svc.UpdateSignInSettings(t.Context(), f.actor, models.SignInChange{TrustSsoEmails: ptr(true)})
		if err != nil || !view.TrustSsoEmails || !f.stored(t).TrustSsoEmails {
			t.Fatalf("got %+v %v", view, err)
		}
	})

	t.Run("refuses with a conflict when trust is turned on between its check and the save", func(t *testing.T) {
		f := setup(t)
		f.license.before = func() {
			rec := f.stored(t)
			rec.TrustSsoEmails = true
			f.store.Put(rec)
		}
		_, err := f.svc.UpdateSignInSettings(t.Context(), f.actor, models.SignInChange{TrustSsoEmails: ptr(false)})
		assertRefused(t, err, http.StatusConflict, "The organization's SSO settings changed while yours were being saved. Reload the page and try again.")
		if !f.stored(t).TrustSsoEmails {
			t.Fatal("the concurrent change was overwritten")
		}
	})

	turnsOff := []struct {
		name      string
		method    models.Provider
		smtpWorks bool
		trusted   bool
	}{
		{"OIDC is active and the instance can send email", models.ProviderOIDC, true, true},
		{"only SAML is active, which never checks SMTP", models.ProviderSAML, false, true},
		{"trust was already off", models.ProviderOIDC, false, false},
	}
	for _, tc := range turnsOff {
		t.Run("turns trusting the IdP's emails off when "+tc.name, func(t *testing.T) {
			f := setup(t, withOrg(func(r *models.Record) { r.TrustSsoEmails = tc.trusted }))
			f.methods.active = []models.ActiveMethod{{Method: tc.method, LastUsed: &usedAt}}
			f.smtp.connected = tc.smtpWorks
			view, err := f.svc.UpdateSignInSettings(t.Context(), f.actor, models.SignInChange{TrustSsoEmails: ptr(false)})
			if err != nil || view.TrustSsoEmails {
				t.Fatalf("got %+v %v", view, err)
			}
		})
	}

	t.Run("keeps SCIM, which another writer owns, as it is", func(t *testing.T) {
		f := setup(t, withOrg(func(r *models.Record) { r.ScimEnabled = true }))
		if _, err := f.svc.UpdateSignInSettings(t.Context(), f.actor, models.SignInChange{BypassOrgAuthEnabled: ptr(true)}); err != nil {
			t.Fatal(err)
		}
		if rec := f.stored(t); !rec.ScimEnabled || !rec.BypassOrgAuthEnabled {
			t.Fatalf("got %+v", rec)
		}
	})
}

func TestAuthorizeScimToggle(t *testing.T) {
	t.Run("allows turning SCIM on with an active OIDC config", func(t *testing.T) {
		f := setup(t)
		f.methods.active = []models.ActiveMethod{{Method: models.ProviderOIDC}}
		if err := f.svc.AuthorizeScimToggle(t.Context(), f.actor, f.orgID, true); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("refuses turning SCIM on with only LDAP active", func(t *testing.T) {
		f := setup(t)
		f.methods.active = []models.ActiveMethod{{Method: models.ProviderLDAP}}
		err := f.svc.AuthorizeScimToggle(t.Context(), f.actor, f.orgID, true)
		assertRefused(t, err, http.StatusBadRequest, "Cannot enable SCIM when neither SAML or OIDC is configured.")
	})

	t.Run("allows turning SCIM off with no SSO config", func(t *testing.T) {
		f := setup(t, withOrg(func(r *models.Record) { r.ScimEnabled = true }))
		if err := f.svc.AuthorizeScimToggle(t.Context(), f.actor, f.orgID, false); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("checks the plan before the permission", func(t *testing.T) {
		f := setup(t, withAccess())
		f.license.plan = service.Plan{}
		err := f.svc.AuthorizeScimToggle(t.Context(), f.actor, f.orgID, true)
		assertRefused(t, err, http.StatusBadRequest, "Failed to enable/disable SCIM provisioning due to plan restriction. Upgrade plan to enable/disable SCIM provisioning.")
	})

	t.Run("refuses an actor without scim:edit", func(t *testing.T) {
		f := setup(t, withAccess(service.AccessEditSso))
		err := f.svc.AuthorizeScimToggle(t.Context(), f.actor, f.orgID, true)
		assertRefused(t, err, http.StatusForbidden, "")
	})
}

func TestRecordGoogleSsoLogin(t *testing.T) {
	t.Run("stamps the root org with the time of the Google SSO sign-in", func(t *testing.T) {
		f := setup(t)
		if err := f.svc.RecordGoogleSsoLogin(t.Context(), f.orgID); err != nil {
			t.Fatal(err)
		}
		if got := f.stored(t).GoogleSsoAuthLastUsed; got == nil || !got.Equal(usedAt) {
			t.Fatalf("got %v", got)
		}
	})

	t.Run("does nothing for an org that no longer exists", func(t *testing.T) {
		f := setup(t)
		if err := f.svc.RecordGoogleSsoLogin(t.Context(), uuid.New()); err != nil {
			t.Fatal(err)
		}
	})
}

func TestDisableEnforcement(t *testing.T) {
	runner := func(f *fixture) pgtx.Runner[service.Stores] {
		return pgtx.NewInMemoryRunner(service.Stores{Settings: f.store}, f.store.Snapshot)
	}

	t.Run("turns enforcement and SCIM off and says they were on", func(t *testing.T) {
		f := setup(t, withOrg(func(r *models.Record) { r.AuthEnforced, r.ScimEnabled, r.BypassOrgAuthEnabled = true, true, true }))
		var wasOn bool
		err := runner(f).Run(t.Context(), func(ctx context.Context, _ service.Stores, tx *pgtx.Tx) (err error) {
			wasOn, err = f.svc.DisableEnforcement(ctx, tx, f.orgID)
			return err
		})
		rec := f.stored(t)
		if err != nil || !wasOn || rec.AuthEnforced || rec.ScimEnabled || !rec.BypassOrgAuthEnabled {
			t.Fatalf("wasOn=%v err=%v rec=%+v", wasOn, err, rec)
		}
	})

	t.Run("says nothing was on when neither was", func(t *testing.T) {
		f := setup(t)
		err := runner(f).Run(t.Context(), func(ctx context.Context, _ service.Stores, tx *pgtx.Tx) error {
			wasOn, err := f.svc.DisableEnforcement(ctx, tx, f.orgID)
			if wasOn {
				t.Error("reported enforcement as on")
			}
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
	})

	t.Run("is undone with the caller's transaction", func(t *testing.T) {
		f := setup(t, withOrg(func(r *models.Record) { r.AuthEnforced, r.ScimEnabled = true, true }))
		failed := errors.New("caller failed")
		err := runner(f).Run(t.Context(), func(ctx context.Context, _ service.Stores, tx *pgtx.Tx) error {
			if _, err := f.svc.DisableEnforcement(ctx, tx, f.orgID); err != nil {
				return err
			}
			return failed
		})
		if !errors.Is(err, failed) {
			t.Fatal(err)
		}
		if rec := f.stored(t); !rec.AuthEnforced || !rec.ScimEnabled {
			t.Fatalf("enforcement stayed off after the rollback: %+v", rec)
		}
	})
}
