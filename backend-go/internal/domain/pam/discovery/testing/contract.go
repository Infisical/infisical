package discoverytest

import (
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/domain/pam/discovery/store"
)

// Fixtures seeds the rows a scan or another PAM domain would have written.
type Fixtures interface {
	NewProject(t *testing.T) string
	AddSource(t *testing.T, projectID, name string, discoveryType models.Type) *models.Source
	AddRun(t *testing.T, sourceID uuid.UUID, status models.RunStatus, errorMessage *string) models.Run
	AddStaged(t *testing.T, sourceID uuid.UUID, name string) uuid.UUID
	AddStale(t *testing.T, sourceID uuid.UUID, accountName string, folderName *string) uuid.UUID
	AddDependency(t *testing.T, discoveredAccountID uuid.UUID, name string) models.Dependency
}

type fakeFixtures struct{ f *FakeStore }

// Fixtures returns fixtures that seed this fake.
func (f *FakeStore) Fixtures() Fixtures { return fakeFixtures{f} }

func (x fakeFixtures) NewProject(*testing.T) string { return uuid.NewString() }
func (x fakeFixtures) AddSource(_ *testing.T, projectID, name string, discoveryType models.Type) *models.Source {
	return x.f.AddSource(projectID, name, discoveryType)
}
func (x fakeFixtures) AddRun(_ *testing.T, sourceID uuid.UUID, status models.RunStatus, errorMessage *string) models.Run {
	return x.f.AddRun(sourceID, status, errorMessage)
}
func (x fakeFixtures) AddStaged(_ *testing.T, sourceID uuid.UUID, name string) uuid.UUID {
	return x.f.AddStaged(sourceID, name)
}
func (x fakeFixtures) AddStale(_ *testing.T, sourceID uuid.UUID, accountName string, folderName *string) uuid.UUID {
	return x.f.AddStale(sourceID, accountName, folderName)
}
func (x fakeFixtures) AddDependency(_ *testing.T, discoveredAccountID uuid.UUID, name string) models.Dependency {
	return x.f.AddDependency(discoveredAccountID, name)
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("find returns nil for a missing source", func(t *testing.T) {
		got, err := s.FindSource(ctx, uuid.New())
		if err != nil || got != nil {
			t.Fatalf("got %v, %v", got, err)
		}
	})

	t.Run("list is scoped to the project, ordered by name and filtered by search", func(t *testing.T) {
		project, other := fx.NewProject(t), fx.NewProject(t)
		fx.AddSource(t, project, "zeta-ad", models.TypeActiveDirectory)
		fx.AddSource(t, project, "alpha-unix", models.TypeUnix)
		fx.AddSource(t, other, "beta", models.TypeUnix)

		all, err := s.ListSources(ctx, project, "")
		if err != nil {
			t.Fatal(err)
		}
		if len(all) != 2 || all[0].Record().Name != "alpha-unix" || all[1].Record().Name != "zeta-ad" {
			t.Fatalf("unexpected sources: %+v", all)
		}
		found, err := s.ListSources(ctx, project, "ZETA")
		if err != nil || len(found) != 1 || found[0].Record().Name != "zeta-ad" {
			t.Fatalf("search: %+v, %v", found, err)
		}
		none, err := s.ListSources(ctx, project, "%")
		if err != nil || len(none) != 0 {
			t.Fatalf("a LIKE wildcard must match literally: %+v, %v", none, err)
		}
	})

	t.Run("runs are newest first, paged, and the latest per source is reported", func(t *testing.T) {
		project := fx.NewProject(t)
		src := fx.AddSource(t, project, "runs", models.TypePostgres)
		idle := fx.AddSource(t, project, "idle", models.TypePostgres)
		first := fx.AddRun(t, src.ID(), models.RunCompleted, nil)
		msg := "boom"
		second := fx.AddRun(t, src.ID(), models.RunFailed, &msg)

		runs, err := s.ListRuns(ctx, src.ID(), 0, 20)
		if err != nil || len(runs) != 2 || runs[0].ID != second.ID || runs[1].ID != first.ID {
			t.Fatalf("runs: %+v, %v", runs, err)
		}
		paged, err := s.ListRuns(ctx, src.ID(), 1, 1)
		if err != nil || len(paged) != 1 || paged[0].ID != first.ID {
			t.Fatalf("paged: %+v, %v", paged, err)
		}
		latest, err := s.LatestRuns(ctx, []uuid.UUID{src.ID(), idle.ID()})
		if err != nil {
			t.Fatal(err)
		}
		if got := latest[src.ID()]; got.ID != second.ID || got.ErrorMessage == nil || *got.ErrorMessage != "boom" {
			t.Fatalf("latest: %+v", got)
		}
		if _, ok := latest[idle.ID()]; ok {
			t.Fatal("a source without runs must have no latest run")
		}
		running, err := s.HasRunningRun(ctx, src.ID())
		if err != nil || running {
			t.Fatalf("running: %v, %v", running, err)
		}
		fx.AddRun(t, src.ID(), models.RunRunning, nil)
		if running, err = s.HasRunningRun(ctx, src.ID()); err != nil || !running {
			t.Fatalf("running after start: %v, %v", running, err)
		}
	})

	t.Run("staged accounts exclude imported and stale rows", func(t *testing.T) {
		project := fx.NewProject(t)
		src := fx.AddSource(t, project, "staged", models.TypeActiveDirectory)
		bob := fx.AddStaged(t, src.ID(), "bob")
		alice := fx.AddStaged(t, src.ID(), "alice")
		fx.AddStale(t, src.ID(), "carol", nil)
		dep := fx.AddDependency(t, bob, "backup-svc")

		accounts, total, err := s.ListStaged(ctx, src.ID(), models.Page{Limit: 20})
		if err != nil || total != 2 || len(accounts) != 2 || accounts[0].ID != alice || accounts[1].ID != bob {
			t.Fatalf("staged: %+v, %d, %v", accounts, total, err)
		}
		page, total, err := s.ListStaged(ctx, src.ID(), models.Page{Search: "BO", Limit: 20})
		if err != nil || total != 1 || len(page) != 1 || page[0].Name != "bob" {
			t.Fatalf("search: %+v, %d, %v", page, total, err)
		}
		deps, err := s.DependenciesOf(ctx, []uuid.UUID{alice, bob})
		if err != nil || len(deps) != 1 || deps[0].ID != dep.ID || deps[0].DiscoveredAccountID != bob {
			t.Fatalf("dependencies: %+v, %v", deps, err)
		}
	})

	t.Run("stale accounts report the managed account name and folder", func(t *testing.T) {
		project := fx.NewProject(t)
		src := fx.AddSource(t, project, "stale", models.TypeActiveDirectory)
		fx.AddStaged(t, src.ID(), "dave")
		folder := "ops"
		zed := fx.AddStale(t, src.ID(), "zed", &folder)
		amy := fx.AddStale(t, src.ID(), "amy", nil)

		accounts, total, err := s.ListStale(ctx, src.ID(), models.Page{Limit: 20})
		if err != nil || total != 2 || len(accounts) != 2 {
			t.Fatalf("stale: %+v, %d, %v", accounts, total, err)
		}
		if accounts[0].ID != amy || accounts[0].FolderName != nil || accounts[1].ID != zed || *accounts[1].FolderName != "ops" {
			t.Fatalf("stale order or folder: %+v", accounts)
		}
		if accounts[1].AccountName != "zed" || accounts[1].LastDiscoveredAt == nil {
			t.Fatalf("stale fields: %+v", accounts[1])
		}
		paged, total, err := s.ListStale(ctx, src.ID(), models.Page{Offset: 1, Limit: 1})
		if err != nil || total != 2 || len(paged) != 1 || paged[0].ID != zed {
			t.Fatalf("paged: %+v, %d, %v", paged, total, err)
		}
	})

	t.Run("delete returns the source and removes it with its runs", func(t *testing.T) {
		project := fx.NewProject(t)
		src := fx.AddSource(t, project, "gone", models.TypeMsSQL)
		fx.AddRun(t, src.ID(), models.RunCompleted, nil)
		deleted, err := s.DeleteSource(ctx, src.ID())
		if err != nil || deleted == nil || deleted.ID() != src.ID() || deleted.Record().Name != "gone" {
			t.Fatalf("delete: %+v, %v", deleted, err)
		}
		if got, _ := s.FindSource(ctx, src.ID()); got != nil {
			t.Fatal("source still present")
		}
		if runs, _ := s.ListRuns(ctx, src.ID(), 0, 20); len(runs) != 0 {
			t.Fatalf("runs survived: %+v", runs)
		}
		if again, err := s.DeleteSource(ctx, src.ID()); err != nil || again != nil {
			t.Fatalf("second delete: %+v, %v", again, err)
		}
	})

	t.Run("create stores a source and refuses a duplicate name in the project", func(t *testing.T) {
		project := fx.NewProject(t)
		existing := fx.AddSource(t, project, "existing", models.TypePostgres)
		config, err := models.ParseConfiguration(models.TypePostgres,
			[]byte(`{"hosts":["db.internal"],"credentialAccountIds":["`+existing.CredentialAccountID().String()+`"]}`))
		if err != nil {
			t.Fatal(err)
		}
		in := models.NewSourceInput{
			ProjectID: project, Name: "fresh", DiscoveryType: models.TypePostgres,
			CredentialAccountID: existing.CredentialAccountID(), Schedule: models.ScheduleDaily, Configuration: config,
		}
		created, err := s.CreateSource(ctx, models.NewSource(in))
		if err != nil || created == nil || created.Name() != "fresh" || created.Record().Schedule != models.ScheduleDaily {
			t.Fatalf("create: %+v, %v", created, err)
		}
		found, _ := s.FindSource(ctx, created.ID())
		if found == nil || len(found.Configuration().CredentialAccountIDs(uuid.Nil)) != 2 {
			t.Fatalf("stored configuration lost: %+v", found)
		}
		in.Name = "existing"
		if _, err := s.CreateSource(ctx, models.NewSource(in)); !errors.Is(err, store.ErrDuplicateName) {
			t.Fatalf("duplicate create: %v", err)
		}
	})

	t.Run("update stores changes, refuses a taken name and reports a missing source", func(t *testing.T) {
		project := fx.NewProject(t)
		src := fx.AddSource(t, project, "first", models.TypeUnix)
		fx.AddSource(t, project, "second", models.TypeUnix)
		renamed, schedule := "renamed", models.ScheduleWeekly
		updated, err := s.UpdateSource(ctx, src.Apply(models.SourceChanges{Name: &renamed, Schedule: &schedule}))
		if err != nil || updated == nil || updated.Name() != "renamed" || updated.Record().Schedule != models.ScheduleWeekly {
			t.Fatalf("update: %+v, %v", updated, err)
		}
		taken := "second"
		if _, err := s.UpdateSource(ctx, src.Apply(models.SourceChanges{Name: &taken})); !errors.Is(err, store.ErrDuplicateName) {
			t.Fatalf("duplicate update: %v", err)
		}
		if found, _ := s.FindSource(ctx, src.ID()); found == nil || found.Name() != "renamed" {
			t.Fatalf("refused update changed the source: %+v", found)
		}
		missing := models.RestoreSource(models.SourceRecord{ID: uuid.New(), ProjectID: project, Name: "x"})
		if got, err := s.UpdateSource(ctx, missing); err != nil || got != nil {
			t.Fatalf("missing update: %+v, %v", got, err)
		}
	})

	runScanContract(t, s, fx)
}
