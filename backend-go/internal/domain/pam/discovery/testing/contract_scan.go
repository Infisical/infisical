package discoverytest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/domain/pam/discovery/store"
)

func intPtr(v int) *int { return &v }

func runScanContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()
	at := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)

	t.Run("a scan's run is created running, then completed or failed", func(t *testing.T) {
		src := fx.AddSource(t, fx.NewProject(t), "scan-runs", models.TypePostgres)
		run, err := s.CreateRun(ctx, src.ID(), models.TriggerSchedule, at)
		if err != nil || run.Status != models.RunRunning || run.TriggeredBy != models.TriggerSchedule {
			t.Fatalf("create: %+v, %v", run, err)
		}
		if running, err := s.HasRunningRun(ctx, src.ID()); err != nil || !running {
			t.Fatalf("running: %v, %v", running, err)
		}
		err = s.CompleteRun(ctx, run.ID, models.RunCompletion{
			DiscoveredCount: 3, NewCount: 2, DependencyCount: intPtr(4), NewDependencyCount: intPtr(1), SkippedAccountCount: intPtr(0),
			MachineErrors: []models.MachineError{{Machine: "db:5432", Error: "refused"}}, CompletedAt: at,
		})
		if err != nil {
			t.Fatal(err)
		}
		failed, err := s.CreateRun(ctx, src.ID(), models.TriggerManual, at)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.FailRun(ctx, failed.ID, "No credential accounts available", at); err != nil {
			t.Fatal(err)
		}
		runs, err := s.ListRuns(ctx, src.ID(), 0, 10)
		if err != nil || len(runs) != 2 {
			t.Fatalf("runs: %+v, %v", runs, err)
		}
		byID := map[uuid.UUID]models.Run{runs[0].ID: runs[0], runs[1].ID: runs[1]}
		done := byID[run.ID]
		if done.Status != models.RunCompleted || done.DiscoveredCount != 3 || done.NewCount != 2 || done.DependencyCount == nil ||
			*done.DependencyCount != 4 || done.SkippedDependencyCount != nil || done.CompletedAt == nil || len(done.MachineErrors) == 0 {
			t.Fatalf("completed run: %+v", done)
		}
		bad := byID[failed.ID]
		if bad.Status != models.RunFailed || bad.ErrorMessage == nil || *bad.ErrorMessage != "No credential accounts available" {
			t.Fatalf("failed run: %+v", bad)
		}
		if running, err := s.HasRunningRun(ctx, src.ID()); err != nil || running {
			t.Fatalf("running after finish: %v, %v", running, err)
		}
		if err := s.SetLastRunAt(ctx, src.ID(), at); err != nil {
			t.Fatal(err)
		}
		found, err := s.FindSource(ctx, src.ID())
		if err != nil || found.Record().LastRunAt == nil || !found.Record().LastRunAt.Equal(at) {
			t.Fatalf("lastRunAt: %+v, %v", found, err)
		}
	})

	t.Run("scheduled sources are the daily and weekly ones", func(t *testing.T) {
		project := fx.NewProject(t)
		daily := fx.AddSource(t, project, "daily", models.TypePostgres)
		manual := fx.AddSource(t, project, "manual", models.TypePostgres)
		schedule := models.ScheduleDaily
		if _, err := s.UpdateSource(ctx, daily.Apply(models.SourceChanges{Schedule: &schedule})); err != nil {
			t.Fatal(err)
		}
		scheduled, err := s.ScheduledSources(ctx)
		if err != nil {
			t.Fatal(err)
		}
		seen := map[uuid.UUID]bool{}
		for _, src := range scheduled {
			seen[src.ID()] = true
		}
		if !seen[daily.ID()] || seen[manual.ID()] {
			t.Fatalf("scheduled: %v", seen)
		}
	})

	t.Run("discovered accounts upsert by fingerprint and keep an imported account's details", func(t *testing.T) {
		src := fx.AddSource(t, fx.NewProject(t), "upserts", models.TypePostgres)
		account := models.SealedAccount{AccountType: models.AccountTypePostgres, Name: "app", Fingerprint: "db:5432:app", EncryptedDetails: []byte{1}}
		if isNew, err := s.UpsertDiscovered(ctx, src.ID(), account, at); err != nil || !isNew {
			t.Fatalf("insert: %v, %v", isNew, err)
		}
		account.Name = "app-renamed"
		if isNew, err := s.UpsertDiscovered(ctx, src.ID(), account, at); err != nil || isNew {
			t.Fatalf("update: %v, %v", isNew, err)
		}
		staged, total, err := s.ListStaged(ctx, src.ID(), models.Page{})
		if err != nil || total != 1 || staged[0].Name != "app-renamed" {
			t.Fatalf("staged: %+v, %d, %v", staged, total, err)
		}

		fx.AddStale(t, src.ID(), "managed", nil)
		links, err := s.FingerprintLinks(ctx, src.ID())
		if err != nil || len(links) != 2 {
			t.Fatalf("links: %+v, %v", links, err)
		}
		var imported models.FingerprintLink
		for _, l := range links {
			if l.ImportedAccountID != nil {
				imported = l
			}
		}
		if imported.ImportedAccountID == nil {
			t.Fatalf("no imported link: %+v", links)
		}
		if isNew, err := s.UpsertDiscovered(ctx, src.ID(), models.SealedAccount{AccountType: "windows-ad", Name: "changed",
			Fingerprint: imported.Fingerprint, EncryptedDetails: []byte{2}}, at); err != nil || isNew {
			t.Fatalf("re-seen imported: %v, %v", isNew, err)
		}
		stale, total, err := s.ListStale(ctx, src.ID(), models.Page{})
		if err != nil || total != 0 {
			t.Fatalf("seeing an imported account again must clear stale: %+v, %v", stale, err)
		}
		if err := s.MarkStale(ctx, []uuid.UUID{imported.ID}); err != nil {
			t.Fatal(err)
		}
		if stale, total, err = s.ListStale(ctx, src.ID(), models.Page{}); err != nil || total != 1 || stale[0].AccountName != "managed" {
			t.Fatalf("marked stale: %+v, %v", stale, err)
		}
		if err := s.DeleteDiscovered(ctx, []uuid.UUID{staged[0].ID}); err != nil {
			t.Fatal(err)
		}
		if links, err = s.FingerprintLinks(ctx, src.ID()); err != nil || len(links) != 1 || links[0].ID != imported.ID {
			t.Fatalf("after delete: %+v, %v", links, err)
		}
		if err := s.MarkStale(ctx, nil); err != nil {
			t.Fatal(err)
		}
		if err := s.DeleteDiscovered(ctx, nil); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("dependencies upsert by identity, stay on a managed account and prune within scope", func(t *testing.T) {
		project := fx.NewProject(t)
		src := fx.AddSource(t, project, "deps", models.TypeActiveDirectory)
		if _, err := s.UpsertDiscovered(ctx, src.ID(), models.SealedAccount{AccountType: models.AccountTypeWindowsAD, Name: "svc",
			Fingerprint: "corp:svc", EncryptedDetails: []byte{1}}, at); err != nil {
			t.Fatal(err)
		}
		fx.AddStale(t, src.ID(), "managed-svc", nil)
		links, err := s.FingerprintLinks(ctx, src.ID())
		if err != nil {
			t.Fatal(err)
		}
		var staged, imported models.FingerprintLink
		for _, l := range links {
			if l.ImportedAccountID != nil {
				imported = l
			} else {
				staged = l
			}
		}

		service := models.DiscoveredDependency{Fingerprint: staged.Fingerprint, Type: "windows-service", Name: "Spooler", Machine: "host-1", Data: map[string]any{"startMode": "auto"}}
		id, isNew, err := s.UpsertDependency(ctx, models.DependencyUpsert{ProjectID: project, Dependency: service, DiscoveredAccountID: &staged.ID})
		if err != nil || !isNew {
			t.Fatalf("insert: %v, %v", isNew, err)
		}
		again, isNew, err := s.UpsertDependency(ctx, models.DependencyUpsert{ProjectID: project, Dependency: service, DiscoveredAccountID: &staged.ID})
		if err != nil || isNew || again != id {
			t.Fatalf("re-seen: %s %v, %v", again, isNew, err)
		}
		deps, err := s.DependenciesOf(ctx, []uuid.UUID{staged.ID})
		if err != nil || len(deps) != 1 || deps[0].ID != id {
			t.Fatalf("dependencies of staged: %+v, %v", deps, err)
		}

		task := models.DiscoveredDependency{Fingerprint: imported.Fingerprint, Type: "scheduled-task", Name: "Backup", Machine: "host-2", Data: map[string]any{}}
		taskID, _, err := s.UpsertDependency(ctx, models.DependencyUpsert{ProjectID: project, Dependency: task, AccountID: imported.ImportedAccountID})
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err := s.UpsertDependency(ctx, models.DependencyUpsert{ProjectID: project, Dependency: task, DiscoveredAccountID: &imported.ID}); err != nil {
			t.Fatal(err)
		}
		managed, err := s.AccountDependencies(ctx, *imported.ImportedAccountID)
		if err != nil || len(managed) != 1 || managed[0].ID != taskID || managed[0].Name != "Backup" {
			t.Fatalf("a dependency on a managed account must stay there: %+v, %v", managed, err)
		}

		stored, err := s.StoredDependencies(ctx, project, []string{staged.Fingerprint, imported.Fingerprint})
		if err != nil || len(stored) != 2 {
			t.Fatalf("stored: %+v, %v", stored, err)
		}
		if other, err := s.StoredDependencies(ctx, fx.NewProject(t), []string{staged.Fingerprint}); err != nil || len(other) != 0 {
			t.Fatalf("stored dependencies must be scoped to the project: %+v, %v", other, err)
		}

		scope := models.DependencyPruneScope{ProjectID: project, AccountIDs: []uuid.UUID{*imported.ImportedAccountID},
			DiscoveredAccountIDs: []uuid.UUID{staged.ID}, ScannedMachines: []string{"host-1"}}
		if err := s.DeleteStaleDependencies(ctx, scope); err != nil {
			t.Fatal(err)
		}
		if stored, err = s.StoredDependencies(ctx, project, []string{staged.Fingerprint, imported.Fingerprint}); err != nil ||
			len(stored) != 1 || stored[0].ID != taskID {
			t.Fatalf("prune must only touch scanned machines: %+v, %v", stored, err)
		}
		scope.ScannedMachines, scope.KeepIDs = []string{"host-2"}, []uuid.UUID{taskID}
		if err := s.DeleteStaleDependencies(ctx, scope); err != nil {
			t.Fatal(err)
		}
		if stored, err = s.StoredDependencies(ctx, project, []string{imported.Fingerprint}); err != nil || len(stored) != 1 {
			t.Fatalf("prune must keep KeepIDs: %+v, %v", stored, err)
		}
	})
}
