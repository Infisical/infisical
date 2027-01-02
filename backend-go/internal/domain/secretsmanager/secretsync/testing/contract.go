package secretsynctest

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/store"
)

// Source is a project with an environment, its root folder and an AWS connection in the
// project's organization: what a sync needs to exist.
type Source struct {
	ProjectID   string
	Environment models.Environment
	Folder      models.Folder
	Connection  models.Connection
}

func newSync(t *testing.T, src Source, name string) *models.SecretSync {
	t.Helper()
	s, err := models.New(models.NewInput{
		Name: name, Destination: models.DestinationAWSParameterStore, IsAutoSyncEnabled: true,
		DestinationConfig: map[string]any{"region": "us-east-1", "path": "/app/"},
		SyncOptions:       map[string]any{"initialSyncBehavior": "overwrite-destination"},
		ProjectID:         src.ProjectID, Folder: src.Folder, Environment: src.Environment, Connection: src.Connection,
	})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// RunStoreContract is the behaviour every store.Store must have. newSource returns a fresh
// project (in a fresh organization) a sync can be created in.
func RunStoreContract(t *testing.T, s store.Store, newSource func(t *testing.T) Source) {
	t.Helper()
	ctx := t.Context()

	t.Run("create then find by id and name with joins", func(t *testing.T) {
		src := newSource(t)
		created, err := s.Create(ctx, newSync(t, src, "prod-sync"))
		if err != nil {
			t.Fatal(err)
		}
		for _, found := range []func() (*models.SecretSync, error){
			func() (*models.SecretSync, error) { return s.FindByID(ctx, created.ID()) },
			func() (*models.SecretSync, error) { return s.FindByName(ctx, src.ProjectID, "prod-sync") },
		} {
			got, err := found()
			if err != nil || got == nil {
				t.Fatalf("find: %v %v", got, err)
			}
			rec := got.Record()
			if rec.Name != "prod-sync" || rec.Version != 1 || rec.CreatedAt.IsZero() ||
				rec.Connection.App != src.Connection.App || rec.Connection.Name != src.Connection.Name ||
				got.EnvironmentSlug() != src.Environment.Slug || got.SecretPath() != "/" ||
				rec.Sync.Status == nil || *rec.Sync.Status != models.StatusPending ||
				rec.DestinationConfig["region"] != "us-east-1" || rec.SyncOptions["includeAllSubFolders"] != false {
				t.Fatalf("unexpected sync: %+v", rec)
			}
		}
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		if got, err := s.FindByID(ctx, uuid.New()); got != nil || err != nil {
			t.Fatalf("got %v %v", got, err)
		}
		if got, err := s.FindByName(ctx, newSource(t).ProjectID, "nope"); got != nil || err != nil {
			t.Fatalf("got %v %v", got, err)
		}
	})

	t.Run("name is unique per project", func(t *testing.T) {
		src := newSource(t)
		if _, err := s.Create(ctx, newSync(t, src, "dup")); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Create(ctx, newSync(t, src, "dup")); !errors.Is(err, store.ErrNameTaken) {
			t.Fatalf("want ErrNameTaken, got %v", err)
		}
		other, err := s.Create(ctx, newSync(t, src, "other"))
		if err != nil {
			t.Fatal(err)
		}
		if err := other.Rename("dup"); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Save(ctx, other); !errors.Is(err, store.ErrNameTaken) {
			t.Fatalf("want ErrNameTaken on save, got %v", err)
		}
		if _, err := s.Create(ctx, newSync(t, newSource(t), "dup")); err != nil {
			t.Fatalf("other project may reuse the name: %v", err)
		}
	})

	t.Run("save writes changes and job state", func(t *testing.T) {
		src := newSource(t)
		created, err := s.Create(ctx, newSync(t, src, "to-save"))
		if err != nil {
			t.Fatal(err)
		}
		desc := "described"
		created.Describe(&desc)
		created.Configure(map[string]any{"region": "eu-west-1", "path": "/x/"})
		created.SetIncludeAllSubFolders(true)
		created.MarkImportPending()
		created.MarkRunning(models.JobSync)
		saved, err := s.Save(ctx, created)
		if err != nil {
			t.Fatal(err)
		}
		rec := saved.Record()
		if *rec.Description != desc || rec.DestinationConfig["region"] != "eu-west-1" || !rec.IncludeAllSubFolders ||
			rec.SyncOptions["includeAllSubFolders"] != true || *rec.Import.Status != models.StatusPending ||
			*rec.Sync.Status != models.StatusRunning {
			t.Fatalf("unexpected saved sync: %+v", rec)
		}
	})

	t.Run("save job writes only that job's state", func(t *testing.T) {
		src := newSource(t)
		created, err := s.Create(ctx, newSync(t, src, "job-state"))
		if err != nil {
			t.Fatal(err)
		}
		stale := models.Restore(created.Record())
		edited := models.Restore(created.Record())
		if err := edited.Rename("renamed-while-running"); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Save(ctx, edited); err != nil {
			t.Fatal(err)
		}
		ranAt := time.Now().UTC().Truncate(time.Millisecond)
		stale.FinishJob(models.JobSync, "job-9", ranAt, "")
		stale.MarkRunning(models.JobRemove)
		saved, err := s.SaveJob(ctx, stale, models.JobSync)
		if err != nil {
			t.Fatal(err)
		}
		rec := saved.Record()
		if rec.Name != "renamed-while-running" || *rec.Sync.Status != models.StatusSucceeded || *rec.Sync.JobID != "job-9" ||
			rec.Sync.At == nil || rec.LastSyncResult == nil || *rec.LastSyncResult != "succeeded" || rec.Remove.Status != nil {
			t.Fatalf("unexpected sync after SaveJob: %+v", rec)
		}
		if err := s.Delete(ctx, created.ID()); err != nil {
			t.Fatal(err)
		}
		if gone, err := s.SaveJob(ctx, stale, models.JobSync); err != nil || gone != nil {
			t.Fatalf("SaveJob on a deleted sync = %v, %v; want nil, nil", gone, err)
		}
	})

	t.Run("list filters, org scope, counts and delete", func(t *testing.T) {
		src := newSource(t)
		a, err := s.Create(ctx, newSync(t, src, "a"))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Create(ctx, newSync(t, src, "b")); err != nil {
			t.Fatal(err)
		}
		all, err := s.List(ctx, store.Filter{ProjectID: src.ProjectID})
		if err != nil || len(all) != 2 {
			t.Fatalf("list: %d %v", len(all), err)
		}
		none, err := s.List(ctx, store.Filter{ProjectID: src.ProjectID, Destination: models.DestinationGitHub})
		if err != nil || len(none) != 0 {
			t.Fatalf("destination filter: %d %v", len(none), err)
		}
		byFolder, err := s.List(ctx, store.Filter{FolderIDs: []uuid.UUID{src.Folder.ID}})
		if err != nil || len(byFolder) != 2 {
			t.Fatalf("folder filter: %d %v", len(byFolder), err)
		}
		inOrg, err := s.ListByDestinationAndOrg(ctx, models.DestinationAWSParameterStore, src.Connection.OrgID)
		if err != nil || len(inOrg) != 2 {
			t.Fatalf("org list: %d %v", len(inOrg), err)
		}
		if n, err := s.CountByOrg(ctx, src.Connection.OrgID); err != nil || n != 2 {
			t.Fatalf("count org: %d %v", n, err)
		}
		if err := s.Delete(ctx, a.ID()); err != nil {
			t.Fatal(err)
		}
		if n, err := s.CountByProject(ctx, src.ProjectID); err != nil || n != 1 {
			t.Fatalf("count project after delete: %d %v", n, err)
		}
		if got, _ := s.FindByID(ctx, a.ID()); got != nil {
			t.Fatal("deleted sync still found")
		}
	})
}
