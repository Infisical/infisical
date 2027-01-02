package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"reflect"
	"testing"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/service"
	secretsynctest "github.com/infisical/api/internal/domain/secretsmanager/secretsync/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

const projectID = "project-1"

type permission struct {
	denied   map[service.Action]bool
	describe bool
}

func (p permission) CanSync(action service.Action, _ *service.Subject) bool { return !p.denied[action] }
func (p permission) CanDescribeSecrets(string, string) bool                 { return p.describe }

type permissions struct{ perm permission }

func (p permissions) ForProject(context.Context, *auth.Identity, string) (service.Permission, error) {
	return p.perm, nil
}

type projects struct{}

func (projects) UsesSecretV2Bridge(context.Context, string) (bool, error) { return true, nil }

type orgs struct{ blocks bool }

func (o orgs) BlocksDuplicateDestinations(context.Context, uuid.UUID) (bool, error) {
	return o.blocks, nil
}

type plans struct{ plan *licensemodels.Plan }

func (p plans) GetPlan(context.Context, string) *licensemodels.Plan { return p.plan }
func (plans) GetResourceLimits(context.Context, string) licensemodels.ResourceLimits {
	return licensemodels.NoResourceLimits()
}

type folders struct {
	env    models.Environment
	folder models.Folder
}

func (f folders) Find(_ context.Context, _, environment, path string) (*models.Environment, *models.Folder, error) {
	if environment != f.env.Slug || path != f.folder.Path {
		return nil, nil, nil
	}
	return &f.env, &f.folder, nil
}

func (f folders) Tree(context.Context, string, string, string) ([]models.Folder, error) {
	return []models.Folder{f.folder}, nil
}

type connections struct{ conn models.Connection }

func (c connections) ConnectForProject(context.Context, *auth.Identity, uuid.UUID, string, string) (models.Connection, error) {
	return c.conn, nil
}

type jobs struct {
	locked  bool
	synced  []uuid.UUID
	imports []models.ImportBehavior
	removes []bool
}

func (j *jobs) IsLocked(context.Context, uuid.UUID) (bool, error) { return j.locked, nil }
func (j *jobs) QueueSync(_ context.Context, id uuid.UUID) error {
	j.synced = append(j.synced, id)
	return nil
}
func (j *jobs) QueueImport(_ context.Context, _ uuid.UUID, b models.ImportBehavior) error {
	j.imports = append(j.imports, b)
	return nil
}
func (j *jobs) QueueRemove(_ context.Context, _ uuid.UUID, deleteOnComplete bool) error {
	j.removes = append(j.removes, deleteOnComplete)
	return nil
}

type secretKeys struct{ keys map[uuid.UUID][]string }

func (s secretKeys) KeysByFolder(context.Context, string, []models.Folder) (map[uuid.UUID][]string, error) {
	return s.keys, nil
}

type alerts struct{ deleted []uuid.UUID }

func (a *alerts) DeleteForSync(_ context.Context, _ *pgtx.Tx, id uuid.UUID) error {
	a.deleted = append(a.deleted, id)
	return nil
}

type env struct {
	svc    *service.Service
	store  *secretsynctest.FakeStore
	jobs   *jobs
	alerts *alerts
	actor  *auth.Identity
	conn   models.Connection
}

func newEnv(t *testing.T, perm permission) *env {
	t.Helper()
	return newEnvWithStore(t, secretsynctest.NewFakeStore(), perm)
}

// newEnvWithStore builds a service over an existing store, to act on it as a different actor.
func newEnvWithStore(t *testing.T, store *secretsynctest.FakeStore, perm permission) *env {
	t.Helper()
	plan, err := licensemodels.RestorePlan(map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	orgID := uuid.New()
	e := &env{
		store:  store,
		jobs:   &jobs{},
		alerts: &alerts{},
		actor:  &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID},
		conn:   models.Connection{ID: uuid.New(), Name: "aws", App: "aws", OrgID: orgID},
	}
	e.svc = service.New(context.Background(), slog.Default(), &service.Deps{
		Store:       e.store,
		Permissions: permissions{perm},
		Projects:    projects{},
		Orgs:        orgs{},
		Plans:       plans{plan},
		Folders: folders{
			env:    models.Environment{ID: uuid.New(), Name: "Development", Slug: "dev"},
			folder: models.Folder{ID: uuid.New(), Path: "/"},
		},
		Connections: connections{e.conn},
		Jobs:        e.jobs,
		SecretKeys:  secretKeys{},
		Alerts:      e.alerts,
		Tx: pgtx.NewInMemoryRunner(service.Stores{Syncs: e.store}, func() func() {
			return func() {}
		}),
	})
	return e
}

func allowAll() permission { return permission{describe: true} }

func createInput(e *env, name string) service.CreateInput {
	return service.CreateInput{
		Destination:       models.DestinationAWSParameterStore,
		Name:              name,
		ProjectID:         projectID,
		ConnectionID:      e.conn.ID,
		Environment:       "dev",
		SecretPath:        "/",
		IsAutoSyncEnabled: true,
		DestinationConfig: map[string]any{"region": "us-east-1", "path": "/app/"},
		SyncOptions:       map[string]any{"initialSyncBehavior": "overwrite-destination"},
	}
}

func mustCreate(t *testing.T, e *env, name string) *models.SecretSync {
	t.Helper()
	sync, err := e.svc.Create(context.Background(), e.actor, createInput(e, name))
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	return sync
}

func assertError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) {
		t.Fatalf("want errutil.Error %d %q, got %v", status, message, err)
	}
	if e.Status != status || (message != "" && e.Message != message) {
		t.Fatalf("want %d %q, got %d %q", status, message, e.Status, e.Message)
	}
}

func assertInvalid(t *testing.T, err error) {
	t.Helper()
	var v *errutil.ValidationError
	if !errors.As(err, &v) {
		assertError(t, err, 422, "")
	}
}

func assertUnchanged(t *testing.T, e *env, before map[uuid.UUID]models.Record) {
	t.Helper()
	if after := e.store.Snapshot(); !reflect.DeepEqual(before, after) {
		t.Fatalf("store changed on rejection")
	}
}

func TestCreateQueuesAutoSync(t *testing.T) {
	e := newEnv(t, allowAll())
	sync := mustCreate(t, e, "my-sync")
	rec := sync.Record()
	if rec.Sync.Status == nil || *rec.Sync.Status != models.StatusPending {
		t.Fatalf("sync status = %v, want pending", rec.Sync.Status)
	}
	if len(e.jobs.synced) != 1 || e.jobs.synced[0] != sync.ID() {
		t.Fatalf("queued syncs = %v", e.jobs.synced)
	}
	if rec.DestinationConfig["path"] != "/app/" {
		t.Fatalf("destination config = %v", rec.DestinationConfig)
	}
}

func TestCreateRejections(t *testing.T) {
	cases := []struct {
		name   string
		perm   permission
		mutate func(in *service.CreateInput)
		check  func(t *testing.T, err error)
	}{
		{
			name:  "missing create permission",
			perm:  permission{denied: map[service.Action]bool{service.ActionCreate: true}, describe: true},
			check: func(t *testing.T, err error) { assertError(t, err, 403, "") },
		},
		{
			name:   "key schema without secretKey placeholder",
			perm:   allowAll(),
			mutate: func(in *service.CreateInput) { in.SyncOptions["keySchema"] = "PREFIX_{{environment}}" },
			check:  func(t *testing.T, err error) { assertInvalid(t, err) },
		},
		{
			name:   "invalid parameter store path",
			perm:   allowAll(),
			mutate: func(in *service.CreateInput) { in.DestinationConfig["path"] = "app" },
			check:  func(t *testing.T, err error) { assertInvalid(t, err) },
		},
		{
			name: "subfolders with import",
			perm: allowAll(),
			mutate: func(in *service.CreateInput) {
				include := true
				in.IncludeAllSubFolders = &include
				in.SyncOptions["initialSyncBehavior"] = "import-prioritize-source"
			},
			check: func(t *testing.T, err error) { assertError(t, err, 400, "") },
		},
		{
			name:   "missing source folder",
			perm:   allowAll(),
			mutate: func(in *service.CreateInput) { in.SecretPath = "/missing" },
			check: func(t *testing.T, err error) {
				assertError(t, err, 400, `Could not find folder with path "/missing" in environment "dev" for project with ID "project-1"`)
			},
		},
		{
			name:   "deferred destination",
			perm:   allowAll(),
			mutate: func(in *service.CreateInput) { in.Destination = models.Destination("humanitec") },
			check: func(t *testing.T, err error) {
				assertError(t, err, 400, "Humanitec is not supported in this version")
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t, tc.perm)
			before := e.store.Snapshot()
			in := createInput(e, "my-sync")
			if tc.mutate != nil {
				tc.mutate(&in)
			}
			_, err := e.svc.Create(context.Background(), e.actor, in)
			tc.check(t, err)
			assertUnchanged(t, e, before)
			if len(e.jobs.synced) != 0 {
				t.Fatalf("queued a sync on rejection")
			}
		})
	}
}

func TestCreateRejectsTakenName(t *testing.T) {
	e := newEnv(t, allowAll())
	mustCreate(t, e, "my-sync")
	before := e.store.Snapshot()
	_, err := e.svc.Create(context.Background(), e.actor, createInput(e, "my-sync"))
	assertError(t, err, 400, `A Secret Sync with the name "my-sync" already exists for the project with ID "project-1"`)
	assertUnchanged(t, e, before)
}

func TestGetNotFoundAndWrongDestination(t *testing.T) {
	e := newEnv(t, allowAll())
	missing := uuid.New()
	_, err := e.svc.Get(context.Background(), e.actor, models.DestinationAWSParameterStore, missing)
	assertError(t, err, 404, `Could not find AWS Parameter Store Sync with ID "`+missing.String()+`"`)

	sync := mustCreate(t, e, "my-sync")
	_, err = e.svc.Get(context.Background(), e.actor, models.DestinationFlyio, sync.ID())
	assertError(t, err, 400, "")
}

func TestListChecksPermissionBeforeReading(t *testing.T) {
	e := newEnv(t, allowAll())
	mustCreate(t, e, "my-sync")
	denied := newEnvWithStore(t, e.store, permission{denied: map[service.Action]bool{service.ActionRead: true}})
	_, err := denied.svc.List(context.Background(), denied.actor, projectID, "")
	assertError(t, err, 403, "")

	found, err := e.svc.List(context.Background(), e.actor, projectID, "")
	if err != nil || len(found) != 1 {
		t.Fatalf("list = %d, %v", len(found), err)
	}
}

func TestTriggerImportRejectsDestinationsThatCannotImport(t *testing.T) {
	e := newEnv(t, allowAll())
	in := createInput(e, "fly")
	in.Destination = models.DestinationFlyio
	in.DestinationConfig = map[string]any{"appId": "app"}
	sync, err := e.svc.Create(context.Background(), e.actor, in)
	if err != nil {
		t.Fatal(err)
	}
	before := e.store.Snapshot()
	_, err = e.svc.TriggerImport(context.Background(), e.actor, models.DestinationFlyio, sync.ID(), models.ImportPrioritizeSource)
	assertError(t, err, 400, "Fly.io does not support importing secrets.")
	assertUnchanged(t, e, before)
	if len(e.jobs.imports) != 0 {
		t.Fatalf("queued an import on rejection")
	}
}

func TestTriggerSyncRefusesWhileLocked(t *testing.T) {
	e := newEnv(t, allowAll())
	sync := mustCreate(t, e, "my-sync")
	e.jobs.locked = true
	before := e.store.Snapshot()
	_, err := e.svc.TriggerSync(context.Background(), e.actor, models.DestinationAWSParameterStore, sync.ID())
	if err == nil {
		t.Fatal("want an error while a job holds the lock")
	}
	assertUnchanged(t, e, before)
}

func TestDelete(t *testing.T) {
	e := newEnv(t, allowAll())
	sync := mustCreate(t, e, "my-sync")

	if _, err := e.svc.Delete(context.Background(), e.actor, models.DestinationAWSParameterStore, sync.ID(), true); err != nil {
		t.Fatal(err)
	}
	if len(e.jobs.removes) != 1 || !e.jobs.removes[0] {
		t.Fatalf("remove jobs = %v, want one deleting on completion", e.jobs.removes)
	}
	if found, _ := e.store.FindByID(context.Background(), sync.ID()); found == nil {
		t.Fatal("removeSecrets deleted the row before the remove job ran")
	}

	e.jobs.locked = false
	if _, err := e.svc.Delete(context.Background(), e.actor, models.DestinationAWSParameterStore, sync.ID(), false); err != nil {
		t.Fatal(err)
	}
	if found, _ := e.store.FindByID(context.Background(), sync.ID()); found != nil {
		t.Fatal("sync still stored after delete")
	}
	if len(e.alerts.deleted) != 1 || e.alerts.deleted[0] != sync.ID() {
		t.Fatalf("alerts deleted for %v", e.alerts.deleted)
	}
}

func TestDeleteWithoutPermissionKeepsSync(t *testing.T) {
	e := newEnv(t, allowAll())
	sync := mustCreate(t, e, "my-sync")
	denied := newEnvWithStore(t, e.store, permission{denied: map[service.Action]bool{service.ActionDelete: true}, describe: true})
	before := e.store.Snapshot()
	_, err := denied.svc.Delete(context.Background(), e.actor, models.DestinationAWSParameterStore, sync.ID(), false)
	assertError(t, err, 403, "")
	assertUnchanged(t, e, before)
}

func TestHandleJobRecordsThatTheDestinationCannotRunYet(t *testing.T) {
	e := newEnv(t, allowAll())
	sync := mustCreate(t, e, "my-sync")
	payload, _ := json.Marshal(map[string]any{"syncId": sync.ID()})
	job := &queue.Job{ID: "job-1", Name: queue.JobSecretSyncSyncSecrets, Payload: payload}
	if err := e.svc.HandleJob(context.Background(), job); err != nil {
		t.Fatal(err)
	}
	found, _ := e.store.FindByID(context.Background(), sync.ID())
	rec := found.Record()
	if rec.Sync.Status == nil || *rec.Sync.Status != models.StatusFailed || rec.Sync.JobID == nil || *rec.Sync.JobID != "job-1" {
		t.Fatalf("sync state = %+v", rec.Sync)
	}
	if rec.Sync.Message == nil || *rec.Sync.Message != "AWS Parameter Store syncs cannot run in this version of Infisical yet." {
		t.Fatalf("message = %v", rec.Sync.Message)
	}
}
