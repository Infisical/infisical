package service_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/domain/pam/discovery/service"
	discoverytest "github.com/infisical/api/internal/domain/pam/discovery/testing"
)

type fakeScanner struct {
	result models.ScanResult
	err    error
	block  bool
}

func (f *fakeScanner) Scan(ctx context.Context, _ service.ScanRequest) (models.ScanResult, error) {
	if f.block {
		<-ctx.Done()
		return models.ScanResult{}, ctx.Err()
	}
	return f.result, f.err
}

type fakeJobs struct {
	mu     sync.Mutex
	queued []uuid.UUID
}

func (f *fakeJobs) EnqueueScan(_ context.Context, id uuid.UUID, _ models.RunTrigger) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.queued = append(f.queued, id)
	return nil
}

type fakeCredentials struct{ none bool }

func (f fakeCredentials) ScanCredentials(context.Context, string, []uuid.UUID) ([]service.ScanCredential, error) {
	if f.none {
		return nil, nil
	}
	return []service.ScanCredential{{AccountType: "postgres"}}, nil
}

type fakeRouting struct{ none bool }

func (f fakeRouting) ResolveGateway(context.Context, *uuid.UUID, *uuid.UUID) (*uuid.UUID, error) {
	if f.none {
		return nil, nil
	}
	id := uuid.New()
	return &id, nil
}

type plainEncryption struct{}

func (plainEncryption) EncryptForProject(_ context.Context, _ string, plain []byte) ([]byte, error) {
	return plain, nil
}

type fakeCaps struct{ caps service.ScanCaps }

func (f fakeCaps) ScanCaps(context.Context, string) (service.ScanCaps, error) { return f.caps, nil }

type fakeScanAudit struct{ events []service.ScanEvent }

func (f *fakeScanAudit) RecordScan(_ context.Context, e service.ScanEvent) error {
	f.events = append(f.events, e)
	return nil
}

type scanEnv struct {
	svc     *service.Service
	store   *discoverytest.FakeStore
	scanner *fakeScanner
	jobs    *fakeJobs
	audit   *fakeScanAudit
	source  *models.Source
}

func newScanEnv(caps service.ScanCaps, creds fakeCredentials, routing fakeRouting) *scanEnv {
	env := &scanEnv{store: discoverytest.NewFakeStore(), scanner: &fakeScanner{}, jobs: &fakeJobs{}, audit: &fakeScanAudit{}}
	env.source = env.store.AddSource(project, "pg", models.TypePostgres)
	env.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: env.store, Permission: fakePermission{admin: true},
		Scan: service.ScanDeps{
			Scanners: map[models.Type]service.Scanner{models.TypePostgres: env.scanner},
			Jobs:     env.jobs, Credentials: creds, Routing: routing, Encryption: plainEncryption{},
			Limits: fakeCaps{caps}, Audit: env.audit,
		},
	})
	return env
}

func discovered(fingerprint string) models.DiscoveredAccount {
	return models.DiscoveredAccount{AccountType: models.AccountTypePostgres, Name: fingerprint, Fingerprint: fingerprint, Details: map[string]any{}}
}

func dependency(fingerprint, name string) models.DiscoveredDependency {
	return models.DiscoveredDependency{Fingerprint: fingerprint, Machine: "host-1", Type: "windows-service", Name: name, Data: map[string]any{}}
}

func capOf(n int) *int { return &n }

func (e *scanEnv) run(t *testing.T) models.Run {
	t.Helper()
	if err := e.svc.RunScan(t.Context(), e.source.ID(), models.TriggerManual); err != nil {
		t.Fatal(err)
	}
	runs := e.store.Runs(e.source.ID())
	if len(runs) == 0 {
		t.Fatal("no run recorded")
	}
	return runs[0]
}

func (e *scanEnv) seed(t *testing.T, fingerprints ...string) {
	t.Helper()
	for _, fp := range fingerprints {
		if _, err := e.store.UpsertDiscovered(t.Context(), e.source.ID(), models.SealedAccount{AccountType: "postgres", Name: fp, Fingerprint: fp}, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
}

func (e *scanEnv) fingerprints(t *testing.T) map[string]bool {
	t.Helper()
	links, err := e.store.FingerprintLinks(t.Context(), e.source.ID())
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]bool{}
	for _, l := range links {
		out[l.Fingerprint] = true
	}
	return out
}

func TestScanRefreshesStoredAccountsAndCapsNewOnes(t *testing.T) {
	env := newScanEnv(service.ScanCaps{DiscoveredAccountsPerSource: capOf(3)}, fakeCredentials{}, fakeRouting{})
	env.seed(t, "a", "b")
	for _, fp := range []string{"a", "b", "c", "d", "e"} {
		env.scanner.result.Accounts = append(env.scanner.result.Accounts, discovered(fp))
	}
	run := env.run(t)
	if run.Status != models.RunCompleted || run.DiscoveredCount != 3 || run.NewCount != 1 || run.SkippedAccountCount == nil ||
		*run.SkippedAccountCount != 2 || run.MachineErrors != nil {
		t.Fatalf("run: %+v", run)
	}
	if got := env.fingerprints(t); len(got) != 3 || !got["c"] || got["d"] {
		t.Fatalf("stored: %v", got)
	}
}

func TestScanStoresEveryAccountWithoutCap(t *testing.T) {
	env := newScanEnv(service.ScanCaps{}, fakeCredentials{}, fakeRouting{})
	env.scanner.result.Accounts = []models.DiscoveredAccount{discovered("a"), discovered("b"), discovered("c")}
	run := env.run(t)
	if run.DiscoveredCount != 3 || run.NewCount != 3 || run.SkippedAccountCount != nil {
		t.Fatalf("run: %+v", run)
	}
}

func TestScanKeepsAtMostTheDependencyCapPerAccount(t *testing.T) {
	env := newScanEnv(service.ScanCaps{DependenciesPerAccount: capOf(2)}, fakeCredentials{}, fakeRouting{})
	env.scanner.result = models.ScanResult{
		Accounts:                  []models.DiscoveredAccount{discovered("a")},
		Dependencies:              []models.DiscoveredDependency{dependency("a", "svc-1"), dependency("a", "svc-2"), dependency("a", "svc-3")},
		ScannedDependencyMachines: []string{"host-1"},
	}
	run := env.run(t)
	if run.SkippedDependencyCount == nil || *run.SkippedDependencyCount != 1 || run.DependencyCount == nil || *run.DependencyCount != 2 ||
		*run.NewDependencyCount != 2 {
		t.Fatalf("run: %+v", run)
	}
}

func TestScanRefreshesStoredDependenciesWhenAccountIsAtCap(t *testing.T) {
	env := newScanEnv(service.ScanCaps{DependenciesPerAccount: capOf(2)}, fakeCredentials{}, fakeRouting{})
	env.seed(t, "a")
	env.scanner.result = models.ScanResult{
		Accounts:                  []models.DiscoveredAccount{discovered("a")},
		Dependencies:              []models.DiscoveredDependency{dependency("a", "svc-1"), dependency("a", "svc-2")},
		ScannedDependencyMachines: []string{"host-1"},
	}
	env.run(t)
	env.scanner.result.Dependencies = append(env.scanner.result.Dependencies, dependency("a", "svc-3"))
	run := env.run(t)
	if *run.SkippedDependencyCount != 1 || *run.DependencyCount != 2 || *run.NewDependencyCount != 0 {
		t.Fatalf("run: %+v", run)
	}
}

func TestScanReplacesAPrunedDependencyAtCap(t *testing.T) {
	env := newScanEnv(service.ScanCaps{DependenciesPerAccount: capOf(1)}, fakeCredentials{}, fakeRouting{})
	env.scanner.result = models.ScanResult{
		Accounts:                  []models.DiscoveredAccount{discovered("a")},
		Dependencies:              []models.DiscoveredDependency{dependency("a", "svc-old")},
		ScannedDependencyMachines: []string{"host-1"},
	}
	env.run(t)
	env.scanner.result.Dependencies = []models.DiscoveredDependency{dependency("a", "svc-new")}
	run := env.run(t)
	if *run.SkippedDependencyCount != 0 || *run.NewDependencyCount != 1 {
		t.Fatalf("run: %+v", run)
	}
	stored, err := env.store.StoredDependencies(t.Context(), project, []string{"a"})
	if err != nil || len(stored) != 1 || stored[0].Name != "svc-new" {
		t.Fatalf("the pruned dependency must be replaced: %+v, %v", stored, err)
	}
}

func TestScanKeepsMachineErrorsSeparateFromSkipped(t *testing.T) {
	env := newScanEnv(service.ScanCaps{DiscoveredAccountsPerSource: capOf(1)}, fakeCredentials{}, fakeRouting{})
	env.scanner.result = models.ScanResult{
		Accounts:      []models.DiscoveredAccount{discovered("a"), discovered("b")},
		MachineErrors: []models.MachineError{{Machine: "host-9", Error: "unreachable"}},
	}
	run := env.run(t)
	var errs []models.MachineError
	if err := json.Unmarshal(run.MachineErrors, &errs); err != nil {
		t.Fatal(err)
	}
	if *run.SkippedAccountCount != 1 || len(errs) != 1 || errs[0] != (models.MachineError{Machine: "host-9", Error: "unreachable"}) {
		t.Fatalf("run: %+v, %+v", run, errs)
	}
}

func TestScanDeletesGoneStagedAccountsOnRecheckedMachines(t *testing.T) {
	env := newScanEnv(service.ScanCaps{}, fakeCredentials{}, fakeRouting{})
	env.seed(t, "db:5432:old", "other:5432:kept")
	env.scanner.result = models.ScanResult{
		Accounts:               []models.DiscoveredAccount{discovered("db:5432:app")},
		ScannedAccountMachines: []string{"db:5432"},
	}
	env.run(t)
	if got := env.fingerprints(t); len(got) != 2 || !got["db:5432:app"] || !got["other:5432:kept"] {
		t.Fatalf("stored: %v", got)
	}
}

func TestScanFailureIsRecordedOnTheRun(t *testing.T) {
	cases := map[string]struct {
		env     *scanEnv
		message string
	}{
		"no credentials": {newScanEnv(service.ScanCaps{}, fakeCredentials{none: true}, fakeRouting{}), "No credential accounts available"},
		"no gateway":     {newScanEnv(service.ScanCaps{}, fakeCredentials{}, fakeRouting{none: true}), "No healthy gateway available for this source"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			tc.env.seed(t, "db:5432:app")
			run := tc.env.run(t)
			if run.Status != models.RunFailed || run.ErrorMessage == nil || *run.ErrorMessage != tc.message {
				t.Fatalf("run: %+v", run)
			}
			if got := tc.env.fingerprints(t); len(got) != 1 {
				t.Fatalf("a failed scan must not touch discovered accounts: %v", got)
			}
			events := tc.env.audit.events
			if len(events) != 1 || events[0].Status != models.RunFailed || *events[0].ErrorMessage != tc.message || events[0].RunID != run.ID {
				t.Fatalf("audit: %+v", events)
			}
			if src := tc.env.store.Source(tc.env.source.ID()); src.Record().LastRunAt == nil {
				t.Fatal("a failed scan must still record lastRunAt")
			}
		})
	}
}

func TestScanCompletionIsAudited(t *testing.T) {
	env := newScanEnv(service.ScanCaps{}, fakeCredentials{}, fakeRouting{})
	env.scanner.result.Accounts = []models.DiscoveredAccount{discovered("a")}
	run := env.run(t)
	events := env.audit.events
	if len(events) != 1 || events[0].Status != models.RunCompleted || *events[0].DiscoveredCount != 1 || *events[0].NewCount != 1 ||
		events[0].RunID != run.ID || events[0].TriggeredBy != models.TriggerManual {
		t.Fatalf("audit: %+v", events)
	}
}

func TestTriggerScanQueuesAScan(t *testing.T) {
	env := newScanEnv(service.ScanCaps{}, fakeCredentials{}, fakeRouting{})
	if err := env.svc.TriggerScan(t.Context(), actor, project, models.TypePostgres, env.source.ID()); err != nil {
		t.Fatal(err)
	}
	if len(env.jobs.queued) != 1 || env.jobs.queued[0] != env.source.ID() {
		t.Fatalf("queued: %v", env.jobs.queued)
	}
}

func TestTriggerScanForAnUnportedProviderIsNotImplemented(t *testing.T) {
	env := newScanEnv(service.ScanCaps{}, fakeCredentials{}, fakeRouting{})
	src := env.store.AddSource(project, "unix", models.TypeUnix)
	err := env.svc.TriggerScan(t.Context(), actor, project, models.TypeUnix, src.ID())
	wantStatus(t, err, 501, "")
	if len(env.jobs.queued) != 0 || len(env.store.Runs(src.ID())) != 0 {
		t.Fatal("a refused trigger must not queue or record a run")
	}
}

func TestScheduledScansQueueOnlyDueSources(t *testing.T) {
	env := newScanEnv(service.ScanCaps{}, fakeCredentials{}, fakeRouting{})
	now := time.Now()
	recent, old := now.Add(-2*time.Hour), now.Add(-25*time.Hour)
	neverRan := env.store.AddSource(project, "daily-new", models.TypePostgres)
	env.store.SetSchedule(neverRan.ID(), models.ScheduleDaily, nil)
	dueDaily := env.store.AddSource(project, "daily-due", models.TypePostgres)
	env.store.SetSchedule(dueDaily.ID(), models.ScheduleDaily, &old)
	notDue := env.store.AddSource(project, "daily-recent", models.TypePostgres)
	env.store.SetSchedule(notDue.ID(), models.ScheduleDaily, &recent)
	weekly := env.store.AddSource(project, "weekly", models.TypePostgres)
	env.store.SetSchedule(weekly.ID(), models.ScheduleWeekly, &old)

	if err := env.svc.RunScheduledScans(t.Context()); err != nil {
		t.Fatal(err)
	}
	queued := map[uuid.UUID]bool{}
	for _, id := range env.jobs.queued {
		queued[id] = true
	}
	if len(queued) != 2 || !queued[neverRan.ID()] || !queued[dueDaily.ID()] {
		t.Fatalf("queued: %v", queued)
	}
}

