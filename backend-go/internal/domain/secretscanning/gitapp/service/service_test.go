package service_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/gitapp/models"
	"github.com/infisical/api/internal/domain/secretscanning/gitapp/service"
	gitapptest "github.com/infisical/api/internal/domain/secretscanning/gitapp/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fixture struct {
	store   *gitapptest.FakeStore
	svc     *service.Service
	deps    *service.Deps
	actor   *auth.Identity
	denied  bool
	checked []service.Action
	orgs    []uuid.UUID
}

func (f *fixture) AssertSecretScanning(_ context.Context, _ *auth.Identity, orgID uuid.UUID, action service.Action) error {
	f.checked = append(f.checked, action)
	f.orgs = append(f.orgs, orgID)
	if f.denied {
		return errutil.Forbidden("denied")
	}
	return nil
}

func newFixture(t *testing.T) *fixture {
	f := &fixture{store: gitapptest.NewFakeStore(), actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}}
	f.deps = &service.Deps{Store: f.store, Permission: f, GitAppSlug: "infisical-radar"}
	f.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), f.deps)
	return f
}

func status(err error) int {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Status
	}
	return 0
}

func (f *fixture) risk(t *testing.T, org uuid.UUID, repo string, age time.Duration) uuid.UUID {
	t.Helper()
	id, err := f.store.Risk(t.Context(), models.Risk{OrgID: org, InstallationID: "1", RepositoryFullName: &repo, CreatedAt: time.Now().Add(-age)})
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func TestCreateInstallationSession(t *testing.T) {
	t.Run("stores a random session for the organization and returns the app slug", func(t *testing.T) {
		f := newFixture(t)
		got, err := f.svc.CreateInstallationSession(t.Context(), f.actor, f.actor.OrgID)
		if err != nil || len(got.SessionID) != 32 || got.GitAppSlug != "infisical-radar" || f.checked[0] != service.ActionCreate {
			t.Fatalf("session = %+v, %v", got, err)
		}
		stored, _ := f.store.FindInstallSession(t.Context(), got.SessionID)
		if stored == nil || stored.OrgID != f.actor.OrgID || *stored.UserID != f.actor.ActorID {
			t.Fatalf("stored = %+v", stored)
		}
	})

	t.Run("on cloud an organization outside the whitelist is refused before the permission check", func(t *testing.T) {
		f := newFixture(t)
		f.deps.IsCloud = true
		f.deps.OrgWhitelist = []string{uuid.NewString()}
		_, err := f.svc.CreateInstallationSession(t.Context(), f.actor, f.actor.OrgID)
		if status(err) != http.StatusBadRequest || err.Error() != "Secret scanning is temporarily unavailable." || len(f.checked) != 0 {
			t.Fatalf("err = %v", err)
		}
		f.deps.OrgWhitelist = []string{f.actor.OrgID.String()}
		if _, err := f.svc.CreateInstallationSession(t.Context(), f.actor, f.actor.OrgID); err != nil {
			t.Fatalf("whitelisted org refused: %v", err)
		}
	})

	t.Run("without permission no session is stored", func(t *testing.T) {
		f := newFixture(t)
		f.denied = true
		if _, err := f.svc.CreateInstallationSession(t.Context(), f.actor, f.actor.OrgID); status(err) != http.StatusForbidden {
			t.Fatalf("err = %v", err)
		}
		if f.store.HasSession(f.actor.OrgID) {
			t.Fatal("session stored")
		}
	})
}

func TestInstallationStatus(t *testing.T) {
	f := newFixture(t)
	org := f.actor.OrgID
	if ok, err := f.svc.InstallationStatus(t.Context(), f.actor, org); ok || err != nil {
		t.Fatalf("before = %v, %v", ok, err)
	}
	_ = f.store.Installation(t.Context(), org)
	if ok, err := f.svc.InstallationStatus(t.Context(), f.actor, org); !ok || err != nil || f.checked[0] != service.ActionRead {
		t.Fatalf("after = %v, %v", ok, err)
	}
	f.denied = true
	if _, err := f.svc.InstallationStatus(t.Context(), f.actor, org); status(err) != http.StatusForbidden {
		t.Fatalf("err = %v", err)
	}
}

func TestListRisks(t *testing.T) {
	f := newFixture(t)
	org := f.actor.OrgID
	f.risk(t, org, "beta/x", time.Minute)
	newest := f.risk(t, org, "acme/y", 0)
	f.risk(t, org, "Acme/z", 2*time.Minute)

	page, err := f.svc.ListRisks(t.Context(), f.actor, org, models.RiskFilter{Limit: 1, OrderBy: models.OrderByCreatedAt, Descending: true, RepositoryNames: []string{"acme/y"}})
	if err != nil || len(page.Risks) != 1 || page.Risks[0].ID != newest || f.checked[0] != service.ActionRead {
		t.Fatalf("page = %+v, %v", page, err)
	}
	if page.TotalCount != 3 {
		t.Fatalf("totalCount = %d, want every risk of the org", page.TotalCount)
	}
	if want := []string{"acme/y", "Acme/z", "beta/x"}; len(page.Repositories) != 3 || page.Repositories[0] != want[0] || page.Repositories[1] != want[1] || page.Repositories[2] != want[2] {
		t.Fatalf("repos = %v, want localeCompare order %v", page.Repositories, want)
	}

	f.denied = true
	if _, err := f.svc.ListRisks(t.Context(), f.actor, org, models.RiskFilter{Limit: 1}); status(err) != http.StatusForbidden {
		t.Fatalf("err = %v", err)
	}
}

func TestExportRisks(t *testing.T) {
	f := newFixture(t)
	org := f.actor.OrgID
	old := f.risk(t, org, "a", time.Minute)
	newest := f.risk(t, org, "b", 0)
	f.risk(t, uuid.New(), "c", 0)
	risks, err := f.svc.ExportRisks(t.Context(), f.actor, org)
	if err != nil || len(risks) != 2 || risks[0].ID != newest || risks[1].ID != old {
		t.Fatalf("risks = %+v, %v", risks, err)
	}
	f.denied = true
	if _, err := f.svc.ExportRisks(t.Context(), f.actor, org); status(err) != http.StatusForbidden {
		t.Fatalf("err = %v", err)
	}
}

func TestUpdateRiskStatus(t *testing.T) {
	for status, resolved := range map[models.RiskStatus]bool{
		models.RiskFalsePositive: true, models.RiskRevoked: true, models.RiskNotRevoked: true, models.RiskUnresolved: false,
	} {
		t.Run(string(status)+" sets isResolved", func(t *testing.T) {
			f := newFixture(t)
			id := f.risk(t, f.actor.OrgID, "a", 0)
			got, err := f.svc.UpdateRiskStatus(t.Context(), f.actor, f.actor.OrgID, id.String(), status)
			if err != nil || *got.Status != string(status) || *got.IsResolved != resolved || f.checked[0] != service.ActionEdit {
				t.Fatalf("risk = %+v, %v", got, err)
			}
		})
	}

	unchanged := func(t *testing.T, f *fixture, id uuid.UUID) {
		t.Helper()
		r, _ := f.store.FindRisk(t.Context(), id)
		if r.Status != nil || *r.IsResolved {
			t.Fatalf("risk changed: %+v", r)
		}
	}

	t.Run("a risk of another organization is not found, even with permission at that organization", func(t *testing.T) {
		f := newFixture(t)
		other := uuid.New()
		id := f.risk(t, other, "a", 0)
		_, err := f.svc.UpdateRiskStatus(t.Context(), f.actor, other, id.String(), models.RiskRevoked)
		if status(err) != http.StatusBadRequest || err.Error() != "Risk not found or access denied" || f.orgs[0] != other {
			t.Fatalf("err = %v", err)
		}
		unchanged(t, f, id)
	})

	t.Run("a missing or malformed risk is not found", func(t *testing.T) {
		f := newFixture(t)
		for _, id := range []string{uuid.NewString(), "not-a-uuid"} {
			if _, err := f.svc.UpdateRiskStatus(t.Context(), f.actor, f.actor.OrgID, id, models.RiskRevoked); err == nil || err.Error() != "Risk not found or access denied" {
				t.Fatalf("%s: err = %v", id, err)
			}
		}
	})

	t.Run("without permission the risk is unchanged", func(t *testing.T) {
		f := newFixture(t)
		id := f.risk(t, f.actor.OrgID, "a", 0)
		f.denied = true
		if _, err := f.svc.UpdateRiskStatus(t.Context(), f.actor, f.actor.OrgID, id.String(), models.RiskRevoked); status(err) != http.StatusForbidden {
			t.Fatalf("err = %v", err)
		}
		unchanged(t, f, id)
	})
}
