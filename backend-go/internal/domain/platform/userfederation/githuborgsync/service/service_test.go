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
	"github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/models"
	githuborgsynctest "github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakePermission struct {
	denied       map[Action]bool
	manualDenied bool
}

func forbidden() error { return errutil.Forbidden("not allowed").WithName("PermissionDenied") }

func (p *fakePermission) AssertGithubOrgSync(_ context.Context, _ *auth.Identity, action Action) error {
	if p.denied[action] {
		return forbidden()
	}
	return nil
}

func (p *fakePermission) AssertManualSync(context.Context, *auth.Identity) error {
	if p.manualDenied {
		return forbidden()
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

// fakeCipher marks ciphertext with a prefix so a test can tell it from plaintext.
type fakeCipher struct{}

func (fakeCipher) Encrypt(_ context.Context, _ uuid.UUID, plaintext []byte) ([]byte, error) {
	return append([]byte("enc:"), plaintext...), nil
}

func (fakeCipher) Decrypt(_ context.Context, _ uuid.UUID, ciphertext []byte) ([]byte, error) {
	return ciphertext[len("enc:"):], nil
}

type githubCheck struct{ token, org string }

type fakeGithub struct {
	checks   []githubCheck
	readable map[string]bool
}

func (g *fakeGithub) AssertOrganizationReadable(_ context.Context, accessToken, organizationName string) error {
	g.checks = append(g.checks, githubCheck{accessToken, organizationName})
	if !g.readable[organizationName] {
		return errutil.BadRequest("Invalid GitHub organisation")
	}
	return nil
}

type fixture struct {
	svc        *Service
	store      *githuborgsynctest.FakeStore
	permission *fakePermission
	license    *fakeLicense
	github     *fakeGithub
	actor      *auth.Identity
}

func setup(t *testing.T) *fixture {
	t.Helper()
	orgID := uuid.New()
	f := &fixture{
		store:      githuborgsynctest.NewFakeStore(),
		permission: &fakePermission{denied: map[Action]bool{}},
		license:    &fakeLicense{features: map[string]any{"githubOrgSync": true}},
		github:     &fakeGithub{readable: map[string]bool{"acme": true, "globex": true}},
		actor:      &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID, RootOrgID: orgID},
	}
	f.svc = New(t.Context(), slog.New(slog.DiscardHandler), &Deps{
		Store: f.store, Permission: f.permission, License: f.license, Cipher: fakeCipher{}, Github: f.github,
	})
	return f
}

// seed stores an active config for acme with token "stored".
func (f *fixture) seed(t *testing.T) models.Record {
	t.Helper()
	config, err := f.store.Insert(t.Context(), models.New(f.actor.OrgID, "acme", true, []byte("enc:stored"), time.Now()))
	if err != nil {
		t.Fatal(err)
	}
	return config.Record()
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

func assertUnchanged(t *testing.T, f *fixture, before models.Record) {
	t.Helper()
	after := f.stored(t)
	if after == nil {
		t.Fatal("the config is gone")
	}
	got := after.Record()
	if got.GithubOrgName != before.GithubOrgName || *got.IsActive != *before.IsActive ||
		string(got.EncryptedGithubOrgAccessToken) != string(before.EncryptedGithubOrgAccessToken) {
		t.Fatalf("config changed: %+v", got)
	}
}

func TestCreateConfig(t *testing.T) {
	t.Run("checks the organization with the token and stores the token encrypted", func(t *testing.T) {
		f := setup(t)
		config, err := f.svc.CreateConfig(t.Context(), f.actor, CreateInput{GithubOrgName: "acme", AccessToken: "tok", IsActive: true})
		if err != nil {
			t.Fatal(err)
		}
		if len(f.github.checks) != 1 || f.github.checks[0] != (githubCheck{"tok", "acme"}) {
			t.Fatalf("checks = %+v", f.github.checks)
		}
		if string(config.EncryptedAccessToken()) != "enc:tok" || !config.IsSyncEnabled() || f.stored(t).ID() != config.ID() {
			t.Fatalf("got %+v", config.Record())
		}
	})

	t.Run("without a token stores none", func(t *testing.T) {
		f := setup(t)
		config, err := f.svc.CreateConfig(t.Context(), f.actor, CreateInput{GithubOrgName: "acme"})
		if err != nil || config.EncryptedAccessToken() != nil || f.github.checks[0].token != "" {
			t.Fatalf("got %v, %v", config, err)
		}
	})

	rejections := []struct {
		name    string
		arrange func(*fixture)
		org     string
		status  int
		message string
	}{
		{"refuses an actor without create", func(f *fixture) { f.permission.denied[ActionCreate] = true }, "acme", http.StatusForbidden, ""},
		{
			"refuses a plan without the feature", func(f *fixture) { f.license.features = map[string]any{} }, "acme", http.StatusBadRequest,
			"Failed to create github organization team sync due to plan restriction. Upgrade plan to create github organization sync.",
		},
		{"refuses an organization GitHub does not show", func(*fixture) {}, "hidden", http.StatusBadRequest, "Invalid GitHub organisation"},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			f := setup(t)
			tc.arrange(f)
			_, err := f.svc.CreateConfig(t.Context(), f.actor, CreateInput{GithubOrgName: tc.org, AccessToken: "tok"})
			assertRefused(t, err, tc.status, tc.message)
			if f.stored(t) != nil {
				t.Fatal("a config was stored")
			}
		})
	}

	t.Run("refuses a second config before asking GitHub", func(t *testing.T) {
		f := setup(t)
		before := f.seed(t)
		_, err := f.svc.CreateConfig(t.Context(), f.actor, CreateInput{GithubOrgName: "globex", AccessToken: "tok"})
		assertRefused(t, err, http.StatusBadRequest, "Organization "+f.actor.OrgID.String()+" already has GitHub Organization sync config.")
		if len(f.github.checks) != 0 {
			t.Fatal("GitHub was asked")
		}
		assertUnchanged(t, f, before)
	})
}

func TestUpdateConfig(t *testing.T) {
	off := false

	t.Run("a state change alone does not ask GitHub", func(t *testing.T) {
		f := setup(t)
		f.seed(t)
		config, err := f.svc.UpdateConfig(t.Context(), f.actor, UpdateInput{IsActive: &off})
		if err != nil || config.IsSyncEnabled() || len(f.github.checks) != 0 {
			t.Fatalf("got %v, %v, checks %v", config, err, f.github.checks)
		}
		if string(f.stored(t).EncryptedAccessToken()) != "enc:stored" {
			t.Fatal("the token changed")
		}
	})

	t.Run("a new organization is checked with the stored token", func(t *testing.T) {
		f := setup(t)
		f.seed(t)
		config, err := f.svc.UpdateConfig(t.Context(), f.actor, UpdateInput{GithubOrgName: "globex"})
		if err != nil || config.GithubOrgName() != "globex" || f.github.checks[0] != (githubCheck{"stored", "globex"}) {
			t.Fatalf("got %v, %v, checks %v", config, err, f.github.checks)
		}
	})

	t.Run("a new token is checked against the stored organization", func(t *testing.T) {
		f := setup(t)
		f.seed(t)
		config, err := f.svc.UpdateConfig(t.Context(), f.actor, UpdateInput{AccessToken: "fresh"})
		if err != nil || string(config.EncryptedAccessToken()) != "enc:fresh" || f.github.checks[0] != (githubCheck{"fresh", "acme"}) {
			t.Fatalf("got %v, %v, checks %v", config, err, f.github.checks)
		}
	})

	rejections := []struct {
		name    string
		arrange func(*fixture)
		in      UpdateInput
		status  int
		message string
	}{
		{"refuses an actor without edit", func(f *fixture) { f.permission.denied[ActionEdit] = true }, UpdateInput{IsActive: &off}, http.StatusForbidden, ""},
		{
			"refuses a plan without the feature", func(f *fixture) { f.license.features = map[string]any{} }, UpdateInput{IsActive: &off}, http.StatusBadRequest,
			"Failed to update github organization team sync due to plan restriction. Upgrade plan to update github organization sync.",
		},
		{
			"refuses an organization GitHub does not show", func(*fixture) {}, UpdateInput{GithubOrgName: "hidden", IsActive: &off},
			http.StatusBadRequest, "Invalid GitHub organisation",
		},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			f := setup(t)
			before := f.seed(t)
			tc.arrange(f)
			_, err := f.svc.UpdateConfig(t.Context(), f.actor, tc.in)
			assertRefused(t, err, tc.status, tc.message)
			assertUnchanged(t, f, before)
		})
	}

	t.Run("refuses an org with no config", func(t *testing.T) {
		f := setup(t)
		_, err := f.svc.UpdateConfig(t.Context(), f.actor, UpdateInput{IsActive: &off})
		assertRefused(t, err, http.StatusBadRequest, "Organization "+f.actor.OrgID.String()+" GitHub organization sync config missing.")
	})
}

func TestGetAndDeleteConfig(t *testing.T) {
	f := setup(t)
	missing := "Organization " + f.actor.OrgID.String() + " GitHub organization sync config missing."

	_, err := f.svc.GetConfig(t.Context(), f.actor)
	assertRefused(t, err, http.StatusNotFound, missing)
	_, err = f.svc.DeleteConfig(t.Context(), f.actor)
	assertRefused(t, err, http.StatusBadRequest, missing)

	before := f.seed(t)
	if config, err := f.svc.GetConfig(t.Context(), f.actor); err != nil || config.ID() != before.ID {
		t.Fatalf("got %v, %v", config, err)
	}
	f.permission.denied[ActionRead] = true
	_, err = f.svc.GetConfig(t.Context(), f.actor)
	assertRefused(t, err, http.StatusForbidden, "")

	f.permission.denied[ActionDelete] = true
	_, err = f.svc.DeleteConfig(t.Context(), f.actor)
	assertRefused(t, err, http.StatusForbidden, "")
	assertUnchanged(t, f, before)

	f.permission.denied[ActionDelete] = false
	f.license.features = map[string]any{}
	_, err = f.svc.DeleteConfig(t.Context(), f.actor)
	assertRefused(t, err, http.StatusBadRequest, "Failed to delete github organization team sync due to plan restriction. Upgrade plan to delete github organization sync.")
	assertUnchanged(t, f, before)

	f.license.features = map[string]any{"githubOrgSync": true}
	deleted, err := f.svc.DeleteConfig(t.Context(), f.actor)
	if err != nil || deleted.ID() != before.ID || f.stored(t) != nil {
		t.Fatalf("got %v, %v", deleted, err)
	}
}

func TestSyncAllTeams(t *testing.T) {
	f := setup(t)
	err := f.svc.SyncAllTeams(t.Context(), f.actor)
	assertRefused(t, err, http.StatusBadRequest, "GitHub organization sync is not configured or not active")

	before := f.seed(t)
	f.permission.manualDenied = true
	assertRefused(t, f.svc.SyncAllTeams(t.Context(), f.actor), http.StatusForbidden, "")

	f.permission.manualDenied = false
	assertRefused(t, f.svc.SyncAllTeams(t.Context(), f.actor), http.StatusNotImplemented, "")
	assertUnchanged(t, f, before)
}
