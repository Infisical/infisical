package gitapptest

import (
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/gitapp/models"
	"github.com/infisical/api/internal/domain/secretscanning/gitapp/store"
)

// RunStoreContract checks the behavior the service relies on. newOrg returns an existing organization's id.
func RunStoreContract(t *testing.T, s store.Store, seed Seeder, newOrg func(t *testing.T) uuid.UUID) {
	t.Helper()
	ctx := t.Context()
	base := time.Now().Add(-time.Hour).Truncate(time.Millisecond)

	org, other := newOrg(t), newOrg(t)
	mustRisk := func(r models.Risk) uuid.UUID {
		t.Helper()
		if r.InstallationID == "" {
			r.InstallationID = "1"
		}
		id, err := seed.Risk(ctx, r)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	oldest := mustRisk(models.Risk{OrgID: org, RepositoryFullName: new("acme/web"), CreatedAt: base, Tags: []string{"a"}})
	middle := mustRisk(models.Risk{OrgID: org, RepositoryFullName: new("acme/api"), CreatedAt: base.Add(time.Minute), IsResolved: new(true)})
	newest := mustRisk(models.Risk{OrgID: org, CreatedAt: base.Add(2 * time.Minute)})
	mustRisk(models.Risk{OrgID: other, RepositoryFullName: new("other/repo"), CreatedAt: base})

	ids := func(risks []models.Risk) []uuid.UUID {
		out := make([]uuid.UUID, len(risks))
		for i, r := range risks {
			out[i] = r.ID
		}
		return out
	}
	list := func(t *testing.T, f models.RiskFilter) []uuid.UUID {
		t.Helper()
		if f.Limit == 0 {
			f.Limit = models.DefaultRiskLimit
		}
		if f.OrderBy == "" {
			f.OrderBy = models.OrderByCreatedAt
		}
		risks, err := s.ListRisks(ctx, org, f)
		if err != nil {
			t.Fatal(err)
		}
		return ids(risks)
	}

	t.Run("lists an organization's risks in the requested order and page", func(t *testing.T) {
		if got := list(t, models.RiskFilter{Descending: true}); !slices.Equal(got, []uuid.UUID{newest, middle, oldest}) {
			t.Fatalf("desc = %v", got)
		}
		if got := list(t, models.RiskFilter{}); !slices.Equal(got, []uuid.UUID{oldest, middle, newest}) {
			t.Fatalf("asc = %v", got)
		}
		if got := list(t, models.RiskFilter{Offset: 1, Limit: 1}); !slices.Equal(got, []uuid.UUID{middle}) {
			t.Fatalf("page = %v", got)
		}
	})

	t.Run("filters by repository and by resolution", func(t *testing.T) {
		if got := list(t, models.RiskFilter{RepositoryNames: []string{"acme/web", "other/repo"}}); !slices.Equal(got, []uuid.UUID{oldest}) {
			t.Fatalf("repos = %v", got)
		}
		if got := list(t, models.RiskFilter{ResolvedStatus: models.ResolvedOnly}); !slices.Equal(got, []uuid.UUID{middle}) {
			t.Fatalf("resolved = %v", got)
		}
		if got := list(t, models.RiskFilter{ResolvedStatus: models.UnresolvedOnly}); !slices.Equal(got, []uuid.UUID{oldest, newest}) {
			t.Fatalf("unresolved = %v", got)
		}
		if got := list(t, models.RiskFilter{ResolvedStatus: models.ResolvedAll}); len(got) != 3 {
			t.Fatalf("all = %v", got)
		}
	})

	t.Run("sorting by name fails, as the column does not exist", func(t *testing.T) {
		if _, err := s.ListRisks(ctx, org, models.RiskFilter{Limit: 10, OrderBy: models.OrderByName}); err == nil {
			t.Fatal("sorting by name succeeded")
		}
	})

	t.Run("counts and lists repositories of the whole organization", func(t *testing.T) {
		count, err := s.CountRisks(ctx, org)
		if err != nil || count != 3 {
			t.Fatalf("count = %d, %v", count, err)
		}
		repos, err := s.ListRiskRepositories(ctx, org)
		slices.Sort(repos)
		if err != nil || !slices.Equal(repos, []string{"acme/api", "acme/web"}) {
			t.Fatalf("repos = %v, %v", repos, err)
		}
	})

	t.Run("lists every risk newest first", func(t *testing.T) {
		risks, err := s.ListAllRisks(ctx, org)
		if err != nil || !slices.Equal(ids(risks), []uuid.UUID{newest, middle, oldest}) {
			t.Fatalf("all = %v, %v", ids(risks), err)
		}
		if got := risks[2]; !slices.Equal(got.Tags, []string{"a"}) || *got.IsResolved || *got.IsFalsePositive || got.InstallationID != "1" {
			t.Fatalf("risk = %+v", got)
		}
	})

	t.Run("finds and updates a risk's status", func(t *testing.T) {
		if r, err := s.FindRisk(ctx, uuid.New()); r != nil || err != nil {
			t.Fatalf("missing risk = %v, %v", r, err)
		}
		r, err := s.UpdateRiskStatus(ctx, oldest, models.RiskRevoked, true)
		if err != nil || r.ID != oldest || *r.Status != string(models.RiskRevoked) || !*r.IsResolved {
			t.Fatalf("updated = %+v, %v", r, err)
		}
		found, err := s.FindRisk(ctx, oldest)
		if err != nil || *found.Status != string(models.RiskRevoked) || !*found.IsResolved || found.OrgID != org {
			t.Fatalf("found = %+v, %v", found, err)
		}
		if r, err := s.UpdateRiskStatus(ctx, uuid.New(), models.RiskRevoked, true); r != nil || err != nil {
			t.Fatalf("missing update = %v, %v", r, err)
		}
	})

	t.Run("reports whether the organization installed the app", func(t *testing.T) {
		if ok, err := s.HasInstallation(ctx, org); ok || err != nil {
			t.Fatalf("before = %v, %v", ok, err)
		}
		if err := seed.Installation(ctx, org); err != nil {
			t.Fatal(err)
		}
		if ok, err := s.HasInstallation(ctx, org); !ok || err != nil {
			t.Fatalf("after = %v, %v", ok, err)
		}
		if ok, _ := s.HasInstallation(ctx, other); ok {
			t.Fatal("other organization installed")
		}
	})

	t.Run("an organization has one pending install session", func(t *testing.T) {
		first, second := uuid.NewString(), uuid.NewString()
		if err := s.UpsertInstallSession(ctx, models.InstallSession{SessionID: first, OrgID: org}); err != nil {
			t.Fatal(err)
		}
		if err := s.UpsertInstallSession(ctx, models.InstallSession{SessionID: second, OrgID: org}); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.FindInstallSession(ctx, first); got != nil {
			t.Fatalf("replaced session still found: %+v", got)
		}
		got, err := s.FindInstallSession(ctx, second)
		if err != nil || got == nil || got.OrgID != org || got.UserID != nil {
			t.Fatalf("session = %+v, %v", got, err)
		}
	})
}
