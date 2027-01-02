package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/queue"
)

// destination stands in for AWS Parameter Store, which otherwise only validates config in this binary.
var destination = &fakeDestination{}

func init() {
	provider.Register(provider.Definition{
		Destination: provider.Slug(models.DestinationAWSParameterStore), Connection: "aws",
		CanImportSecrets: true, CanRemoveSecretsOnDeletion: true,
		ParseConfig: func(raw json.RawMessage) (json.RawMessage, error) { return raw, nil },
		Impl:        destination,
	})
}

type fakeDestination struct {
	synced, removed provider.SecretMap
	existing        provider.SecretMap
	err             error
	calls           []string
}

func (d *fakeDestination) reset() { *d = fakeDestination{} }

func (d *fakeDestination) Sync(_ context.Context, _ *provider.Deps, _ *provider.Sync, payload provider.Payload) error {
	d.calls = append(d.calls, "sync")
	if d.err != nil {
		return d.err
	}
	secrets, err := payload.Flatten(false)
	d.synced = secrets
	return err
}

func (d *fakeDestination) Get(context.Context, *provider.Deps, *provider.Sync) (provider.SecretMap, error) {
	d.calls = append(d.calls, "get")
	return d.existing, d.err
}

func (d *fakeDestination) Remove(_ context.Context, _ *provider.Deps, _ *provider.Sync, payload provider.Payload) error {
	d.calls = append(d.calls, "remove")
	if d.err != nil {
		return d.err
	}
	secrets, err := payload.Flatten(false)
	d.removed = secrets
	return err
}

type workerFakes struct {
	locks    locks
	slots    slots
	secrets  secrets
	writer   writer
	failures failures
	audit    audits
}

type locks struct {
	busy     bool
	released int
}

func (l *locks) Acquire(context.Context, uuid.UUID) (func(context.Context) error, error) {
	if l.busy {
		return nil, errors.New("resource locked")
	}
	return func(context.Context) error { l.released++; return nil }, nil
}

type slots struct {
	full              bool
	admitted, release int
}

func (s *slots) TryAdmit(context.Context, uuid.UUID) (bool, error) {
	if s.full {
		return false, nil
	}
	s.admitted++
	return true, nil
}

func (s *slots) Release(context.Context, uuid.UUID) error { s.release++; return nil }

type credentials struct{ revealed *json.RawMessage }

func (c credentials) Reveal(_ context.Context, id uuid.UUID) (provider.Connection, error) {
	conn := provider.Connection{ID: id, App: "aws"}
	if c.revealed != nil {
		conn.Credentials = *c.revealed
	}
	return conn, nil
}

type secrets struct{ list []service.SourceSecret }

func (s *secrets) Secrets(context.Context, string, string, []models.Folder, bool) ([]service.SourceSecret, error) {
	return s.list, nil
}

type writer struct{ created, updated []service.ImportedSecret }

func (w *writer) CreateMany(_ context.Context, _, _, _ string, list []service.ImportedSecret) error {
	w.created = append(w.created, list...)
	return nil
}

func (w *writer) UpdateMany(_ context.Context, _, _, _ string, list []service.ImportedSecret) error {
	w.updated = append(w.updated, list...)
	return nil
}

type failures struct{ kinds []models.JobKind }

func (f *failures) QueueFailureNotifications(_ context.Context, _ *models.SecretSync, kind models.JobKind) error {
	f.kinds = append(f.kinds, kind)
	return nil
}

type audits struct{ events []auditlog.Event }

func (a *audits) RecordOrFail(_ context.Context, _ *auth.Identity, in *auditlog.RecordInput) error {
	a.events = append(a.events, in.Event)
	return nil
}

func runJob(t *testing.T, e *env, name string, payload map[string]any, attemptsMade, maxAttempts int) error {
	t.Helper()
	raw, _ := json.Marshal(payload)
	return e.svc.HandleJob(context.Background(), &queue.Job{ID: "job-1", Name: name, Payload: raw, AttemptsMade: attemptsMade, MaxAttempts: maxAttempts})
}

func newWorkerEnv(t *testing.T) (*env, *models.SecretSync) {
	t.Helper()
	destination.reset()
	t.Cleanup(destination.reset)
	e := newEnv(t, allowAll())
	return e, mustCreate(t, e, "worker-sync")
}

func record(t *testing.T, e *env, id uuid.UUID) models.Record {
	t.Helper()
	found, err := e.store.FindByID(context.Background(), id)
	if err != nil || found == nil {
		t.Fatalf("find %s: %v, %v", id, found, err)
	}
	return found.Record()
}

func TestSyncJobSendsTheSecretsAndRecordsSuccess(t *testing.T) {
	e, sync := newWorkerEnv(t)
	e.worker.secrets.list = []service.SourceSecret{{Key: "API_KEY", Path: "/", Value: "v1", ID: "s1"}}

	if err := runJob(t, e, queue.JobSecretSyncSyncSecrets, map[string]any{"syncId": sync.ID()}, 0, 5); err != nil {
		t.Fatal(err)
	}
	if destination.synced["API_KEY"].Value != "v1" {
		t.Fatalf("synced = %+v", destination.synced)
	}
	rec := record(t, e, sync.ID())
	if *rec.Sync.Status != models.StatusSucceeded || *rec.Sync.JobID != "job-1" || rec.Sync.At == nil || rec.Sync.Message != nil ||
		rec.LastSyncResult == nil || *rec.LastSyncResult != "succeeded" {
		t.Fatalf("sync state = %+v, lastSyncResult %v", rec.Sync, rec.LastSyncResult)
	}
	if len(e.worker.audit.events) != 1 || e.worker.audit.events[0].Type != auditlog.EventTypeSecretSyncSyncSecrets {
		t.Fatalf("audit = %+v", e.worker.audit.events)
	}
	if e.worker.locks.released != 1 || e.worker.slots.admitted != 1 || e.worker.slots.release != 1 {
		t.Fatalf("lock released %d, slots admitted %d released %d", e.worker.locks.released, e.worker.slots.admitted, e.worker.slots.release)
	}
	if len(e.worker.failures.kinds) != 0 {
		t.Fatalf("unexpected failure notices %v", e.worker.failures.kinds)
	}
}

func TestSyncJobRetriesAProviderErrorUntilTheLastAttempt(t *testing.T) {
	e, sync := newWorkerEnv(t)
	destination.err = errors.New("connection reset")

	if err := runJob(t, e, queue.JobSecretSyncSyncSecrets, map[string]any{"syncId": sync.ID()}, 0, 5); err == nil {
		t.Fatal("first attempt: want the error back so the queue retries")
	}
	if rec := record(t, e, sync.ID()); *rec.Sync.Status != models.StatusRunning || rec.LastSyncResult != nil {
		t.Fatalf("after a retryable failure: %+v", rec.Sync)
	}
	if len(e.worker.failures.kinds) != 0 {
		t.Fatal("no failure notice before the last attempt")
	}

	if err := runJob(t, e, queue.JobSecretSyncSyncSecrets, map[string]any{"syncId": sync.ID()}, 4, 5); err == nil {
		t.Fatal("last attempt: want the error back")
	}
	rec := record(t, e, sync.ID())
	if *rec.Sync.Status != models.StatusFailed || *rec.Sync.Message != "connection reset" || rec.Sync.At != nil || *rec.LastSyncResult != "failed" {
		t.Fatalf("after the last attempt: %+v", rec.Sync)
	}
	if !reflect.DeepEqual(e.worker.failures.kinds, []models.JobKind{models.JobSync}) {
		t.Fatalf("failure notices = %v", e.worker.failures.kinds)
	}
}

func TestSyncJobFinishesAPermanentErrorWithoutRetrying(t *testing.T) {
	e, sync := newWorkerEnv(t)
	destination.err = &provider.Error{Message: "Invalid region", SecretKey: "API_KEY", Permanent: true}

	if err := runJob(t, e, queue.JobSecretSyncSyncSecrets, map[string]any{"syncId": sync.ID()}, 0, 5); err != nil {
		t.Fatalf("permanent failure must not be retried: %v", err)
	}
	rec := record(t, e, sync.ID())
	if *rec.Sync.Status != models.StatusFailed || *rec.Sync.Message != `{"message":"Invalid region","secretKey":"API_KEY"}` {
		t.Fatalf("sync state = %+v message %q", rec.Sync, *rec.Sync.Message)
	}
}

func TestSyncJobTruncatesLongErrorMessages(t *testing.T) {
	e, sync := newWorkerEnv(t)
	destination.err = errors.New(strings.Repeat("x", 2000))

	_ = runJob(t, e, queue.JobSecretSyncSyncSecrets, map[string]any{"syncId": sync.ID()}, 4, 5)
	message := *record(t, e, sync.ID()).Sync.Message
	if len(message) != 1024 || !strings.HasSuffix(message, "...") {
		t.Fatalf("message length %d", len(message))
	}
}

func TestSyncJobRefusesDuplicateNamesAcrossFolders(t *testing.T) {
	e, sync := newWorkerEnv(t)
	e.worker.secrets.list = []service.SourceSecret{{Key: "A", Path: "/"}, {Key: "A", Path: "/nested"}}

	if err := runJob(t, e, queue.JobSecretSyncSyncSecrets, map[string]any{"syncId": sync.ID()}, 0, 5); err != nil {
		t.Fatal(err)
	}
	message := *record(t, e, sync.ID()).Sync.Message
	if !strings.Contains(message, `These names are used in more than one folder: \"A\" in / and /nested`) {
		t.Fatalf("message = %s", message)
	}
}

func TestBusySyncJobIsRequeuedWithoutChangingTheSync(t *testing.T) {
	e, sync := newWorkerEnv(t)
	e.worker.locks.busy = true
	before := record(t, e, sync.ID())

	if err := runJob(t, e, queue.JobSecretSyncSyncSecrets, map[string]any{"syncId": sync.ID(), "failedToAcquireLockCount": 3}, 0, 5); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(e.jobs.requeued, []int{4}) {
		t.Fatalf("requeued = %v", e.jobs.requeued)
	}
	if after := record(t, e, sync.ID()); !reflect.DeepEqual(before, after) || len(destination.calls) != 0 {
		t.Fatalf("sync changed: %+v -> %+v, calls %v", before, after, destination.calls)
	}
}

func TestSyncJobWaitsForAConnectionSlot(t *testing.T) {
	e, sync := newWorkerEnv(t)
	e.worker.slots.full = true

	if err := runJob(t, e, queue.JobSecretSyncSyncSecrets, map[string]any{"syncId": sync.ID()}, 0, 5); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(e.jobs.requeued, []int{1}) || len(destination.calls) != 0 || e.worker.locks.released != 1 {
		t.Fatalf("requeued %v, calls %v, lock released %d", e.jobs.requeued, destination.calls, e.worker.locks.released)
	}
}

func TestSyncJobFailsAfterTooManyRequeues(t *testing.T) {
	e, sync := newWorkerEnv(t)
	e.worker.locks.busy = true

	if err := runJob(t, e, queue.JobSecretSyncSyncSecrets, map[string]any{"syncId": sync.ID(), "failedToAcquireLockCount": 120}, 0, 5); err != nil {
		t.Fatal(err)
	}
	rec := record(t, e, sync.ID())
	if len(e.jobs.requeued) != 0 || *rec.Sync.Status != models.StatusFailed || rec.LastSyncResult != nil ||
		*rec.Sync.Message != "Failed to run job. This typically happens when a sync is already in progress. Please try again." {
		t.Fatalf("requeued %v, sync %+v", e.jobs.requeued, rec.Sync)
	}
	if !reflect.DeepEqual(e.worker.failures.kinds, []models.JobKind{models.JobSync}) {
		t.Fatalf("failure notices = %v", e.worker.failures.kinds)
	}
}

func TestJobForADeletedSyncIsDropped(t *testing.T) {
	e, _ := newWorkerEnv(t)
	if err := runJob(t, e, queue.JobSecretSyncSyncSecrets, map[string]any{"syncId": uuid.New()}, 0, 5); err != nil {
		t.Fatal(err)
	}
	if len(destination.calls) != 0 || len(e.worker.audit.events) != 0 {
		t.Fatalf("calls %v, audit %v", destination.calls, e.worker.audit.events)
	}
}

func TestRemoveJobDeletesTheSyncWhenAsked(t *testing.T) {
	e, sync := newWorkerEnv(t)
	e.worker.secrets.list = []service.SourceSecret{{Key: "A", Path: "/", Value: "1"}, {Key: "A", Path: "/nested", Value: "2"}}

	if err := runJob(t, e, queue.JobSecretSyncRemoveSecrets, map[string]any{"syncId": sync.ID(), "deleteSyncOnComplete": true}, 0, 1); err != nil {
		t.Fatal(err)
	}
	if destination.removed["A"].Value != "1" {
		t.Fatalf("removed = %+v (duplicate names must not block a removal)", destination.removed)
	}
	if found, _ := e.store.FindByID(context.Background(), sync.ID()); found != nil {
		t.Fatal("sync still exists")
	}
	if !reflect.DeepEqual(e.alerts.deleted, []uuid.UUID{sync.ID()}) {
		t.Fatalf("alerts deleted = %v", e.alerts.deleted)
	}
	if len(e.worker.audit.events) != 1 || e.worker.audit.events[0].Type != auditlog.EventTypeSecretSyncRemoveSecrets {
		t.Fatalf("audit = %+v", e.worker.audit.events)
	}
}

func TestFailedRemoveJobKeepsTheSync(t *testing.T) {
	e, sync := newWorkerEnv(t)
	destination.err = &provider.Error{Message: "denied", Permanent: true}

	if err := runJob(t, e, queue.JobSecretSyncRemoveSecrets, map[string]any{"syncId": sync.ID(), "deleteSyncOnComplete": true}, 0, 1); err != nil {
		t.Fatal(err)
	}
	rec := record(t, e, sync.ID())
	if *rec.Remove.Status != models.StatusFailed || *rec.Remove.Message != `{"message":"denied"}` || rec.Remove.At != nil {
		t.Fatalf("remove state = %+v", rec.Remove)
	}
	if !reflect.DeepEqual(e.worker.failures.kinds, []models.JobKind{models.JobRemove}) {
		t.Fatalf("failure notices = %v", e.worker.failures.kinds)
	}
}

func TestImportJobPrioritizingSourceOnlyAddsMissingSecrets(t *testing.T) {
	e, sync := newWorkerEnv(t)
	e.worker.secrets.list = []service.SourceSecret{{Key: "SAME", Value: "1"}, {Key: "DIFFERENT", Value: "source"}, {Key: "EMPTIED", Value: "kept"}}
	destination.existing = provider.SecretMap{
		"SAME": {Value: "1"}, "DIFFERENT": {Value: "destination"}, "EMPTIED": {Value: ""}, "NEW": {Value: "n"},
	}

	if err := runJob(t, e, queue.JobSecretSyncImportSecrets, map[string]any{"syncId": sync.ID(), "importBehavior": "prioritize-source"}, 0, 1); err != nil {
		t.Fatal(err)
	}
	if len(e.worker.writer.created) != 1 || e.worker.writer.created[0].Key != "NEW" || len(e.worker.writer.updated) != 0 {
		t.Fatalf("created %+v, updated %+v", e.worker.writer.created, e.worker.writer.updated)
	}
	rec := record(t, e, sync.ID())
	if *rec.Import.Status != models.StatusSucceeded || rec.Import.At == nil {
		t.Fatalf("import state = %+v", rec.Import)
	}
	metadata := e.worker.audit.events[0].Metadata.(auditlog.SecretSyncImportSecretsEventMetadata)
	if !reflect.DeepEqual(metadata.SkippedSecretKeys, []string{"DIFFERENT", "EMPTIED"}) || *metadata.ImportedSecretCount != 1 {
		t.Fatalf("audit metadata = %+v", metadata)
	}
}

func TestImportJobPrioritizingDestinationOverwritesChangedSecrets(t *testing.T) {
	e, sync := newWorkerEnv(t)
	e.worker.secrets.list = []service.SourceSecret{{Key: "DIFFERENT", Value: "source"}}
	destination.existing = provider.SecretMap{"DIFFERENT": {Value: "destination"}}

	if err := runJob(t, e, queue.JobSecretSyncImportSecrets, map[string]any{"syncId": sync.ID(), "importBehavior": "prioritize-destination"}, 0, 1); err != nil {
		t.Fatal(err)
	}
	if len(e.worker.writer.updated) != 1 || e.worker.writer.updated[0].Value != "destination" {
		t.Fatalf("updated %+v", e.worker.writer.updated)
	}
}

func TestFirstSyncImportsBeforeWritingWhenAsked(t *testing.T) {
	destination.reset()
	t.Cleanup(destination.reset)
	e := newEnv(t, allowAll())
	in := createInput(e, "import-first")
	in.SyncOptions = map[string]any{"initialSyncBehavior": "import-prioritize-destination"}
	sync, err := e.svc.Create(context.Background(), e.actor, in)
	if err != nil {
		t.Fatal(err)
	}
	destination.existing = provider.SecretMap{"FROM_DESTINATION": {Value: "d"}}

	if err := runJob(t, e, queue.JobSecretSyncSyncSecrets, map[string]any{"syncId": sync.ID()}, 0, 5); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(destination.calls, []string{"get", "sync"}) || len(e.worker.writer.created) != 1 {
		t.Fatalf("calls %v, created %+v", destination.calls, e.worker.writer.created)
	}
}
