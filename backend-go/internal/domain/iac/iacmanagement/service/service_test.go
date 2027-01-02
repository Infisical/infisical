package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/service"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	iactest "github.com/infisical/api/internal/domain/iac/iacmanagement/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const projectID = "project-1"

var orgID = uuid.New()

// grants is what the actor may do in every project: "subject:action" keys.
type grants map[string]bool

var (
	operator = grants{}
	viewer   = grants{}
)

func init() {
	for _, subject := range []string{service.SubjectRuns, service.SubjectVariables, service.SubjectState, service.SubjectSettings} {
		viewer[subject+":"+service.ActionRead] = true
		for _, action := range []string{service.ActionRead, service.ActionEdit, service.ActionCreate, service.ActionDelete,
			service.ActionPlan, service.ActionApply, service.ActionCancel, service.ActionManageEnvironment,
			service.ActionReadRaw, service.ActionLock, service.ActionForceUnlock, service.ActionImport} {
			operator[subject+":"+action] = true
		}
	}
}

type fakePermission struct{ grants grants }

func (p fakePermission) IacPermission(context.Context, *auth.Identity, string) (service.ProjectPermission, error) {
	return projectPermission(p), nil
}

type projectPermission struct{ grants grants }

func (p projectPermission) Assert(action, subject string) error {
	if !p.Can(action, subject) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, subject)
	}
	return nil
}

func (p projectPermission) Can(action, subject string) bool { return p.grants[subject+":"+action] }

func (p projectPermission) OrgID() string { return orgID.String() }

// readableRepositories stands in for GitHub: every branch of every repository can be read.
type readableRepositories struct{}

func (readableRepositories) AssertBranchReadable(context.Context, *auth.Identity, string, models.VcsSettings) error {
	return nil
}

// reversingCiphers stands in for the project data key: its cipher text is the plain text reversed.
type reversingCiphers struct{}

func (reversingCiphers) ProjectCipher(context.Context, string) (service.Cipher, error) {
	return reversingCiphers{}, nil
}

func (reversingCiphers) Encrypt(plain []byte) ([]byte, error) { return reversed(plain), nil }

func (reversingCiphers) Decrypt(blob []byte) ([]byte, error) { return reversed(blob), nil }

func reversed(b []byte) []byte {
	out := make([]byte, len(b))
	for i, c := range b {
		out[len(b)-1-i] = c
	}
	return out
}

type env struct {
	github   *fakeGitHub
	gateways *fakeGateways
	fake *iactest.Fake
	svc  func(grants) *service.Service
	user *auth.Identity
}

func newEnv(t *testing.T) *env {
	t.Helper()
	fake := iactest.NewFake()
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	github, gateways := newFakeGitHub(), &fakeGateways{}
	return &env{
		github:   github,
		gateways: gateways,
		fake: fake,
		user: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID},
		svc: func(g grants) *service.Service {
			return service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
				Stores:       fake.Stores(),
				Tx:           pgtx.NewInMemoryRunner(fake.Stores(), fake.Snapshot),
				Permission:   fakePermission{grants: g},
				GitHub:       github,
				Executors:    gateways,
				SiteURL:      "https://app.example.com",
				Ciphers:      reversingCiphers{},
				Repositories: readableRepositories{},
				Now:          func() time.Time { return now },
			})
		},
	}
}

func (e *env) createStack(t *testing.T, name string) *models.Stack {
	t.Helper()
	stack, err := e.svc(operator).CreateStack(context.Background(), e.user, projectID, name, service.StackAttributes{})
	if err != nil {
		t.Fatalf("CreateStack(%s): %v", name, err)
	}
	return stack
}

func (e *env) stackNames(t *testing.T) []string {
	t.Helper()
	stacks, err := e.fake.Stores().Stacks.ListByProjectID(context.Background(), projectID)
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, len(stacks))
	for i, stack := range stacks {
		names[i] = stack.Name()
	}
	return names
}

func assertStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) {
		t.Fatalf("err = %v, want an errutil.Error with status %d", err, status)
	}
	if e.Status != status {
		t.Fatalf("status = %d (%s), want %d", e.Status, e.Message, status)
	}
	if message != "" && e.Message != message {
		t.Fatalf("message = %q, want %q", e.Message, message)
	}
}

func TestSettingsDefaultsWithoutStoringARow(t *testing.T) {
	e := newEnv(t)
	settings, err := e.svc(viewer).GetProjectSettings(context.Background(), e.user, projectID)
	if err != nil {
		t.Fatal(err)
	}
	if settings.Record().GatewayID != nil || settings.Record().GatewayPoolID != nil {
		t.Fatalf("defaults have an executor: %+v", settings.Record())
	}
	stored, err := e.fake.Stores().ProjectSettings.FindByProjectID(context.Background(), projectID)
	if err != nil || stored != nil {
		t.Fatalf("stored = %v, %v; want no row", stored, err)
	}
}

func TestSettingsRefuseActorWithoutRead(t *testing.T) {
	e := newEnv(t)
	_, err := e.svc(grants{}).GetProjectSettings(context.Background(), e.user, projectID)
	assertStatus(t, err, http.StatusForbidden, "")
}

func TestStackRefusesDuplicateName(t *testing.T) {
	e := newEnv(t)
	e.createStack(t, "network")
	_, err := e.svc(operator).CreateStack(context.Background(), e.user, projectID, "network", service.StackAttributes{})
	assertStatus(t, err, http.StatusConflict, "")
	if names := e.stackNames(t); len(names) != 1 {
		t.Fatalf("stacks = %v, want only the first", names)
	}
}

func TestStackRefusesViewerWrites(t *testing.T) {
	e := newEnv(t)
	stack := e.createStack(t, "network")
	ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
	ctx := context.Background()
	svc := e.svc(viewer)

	_, err := svc.CreateStack(ctx, e.user, projectID, "other", service.StackAttributes{})
	assertStatus(t, err, http.StatusForbidden, "")
	name := "renamed"
	_, err = svc.UpdateStack(ctx, e.user, ref, service.StackAttributes{Name: &name})
	assertStatus(t, err, http.StatusForbidden, "")
	_, err = svc.DeleteStack(ctx, e.user, ref)
	assertStatus(t, err, http.StatusForbidden, "")

	if names := e.stackNames(t); len(names) != 1 || names[0] != "network" {
		t.Fatalf("stacks = %v, want [network] unchanged", names)
	}
}

func TestStackUpdateRefusesEmptyPatch(t *testing.T) {
	e := newEnv(t)
	stack := e.createStack(t, "network")
	_, err := e.svc(operator).UpdateStack(context.Background(), e.user,
		store.StackRef{ProjectID: projectID, StackID: stack.ID()}, service.StackAttributes{})
	assertStatus(t, err, http.StatusBadRequest, "Nothing to update")
}

func TestStackLimitPerProject(t *testing.T) {
	e := newEnv(t)
	for i := range store.MaxStacksPerProject {
		e.createStack(t, "stack-"+uuid.NewString()[:8]+"-"+string(rune('a'+i%26)))
	}
	_, err := e.svc(operator).CreateStack(context.Background(), e.user, projectID, "one-too-many", service.StackAttributes{})
	if err == nil {
		t.Fatal("created a stack past the limit")
	}
	if n := len(e.stackNames(t)); n != store.MaxStacksPerProject {
		t.Fatalf("stacks = %d, want %d", n, store.MaxStacksPerProject)
	}
}

func insertRun(t *testing.T, e *env, stack *models.Stack) *models.Run {
	t.Helper()
	run, err := models.NewRun(models.NewRunInput{
		ProjectID: projectID, StackID: stack.ID(), Kind: models.RunKindPlanAndApply, Trigger: models.RunTriggerManual,
		Settings: stack.ExecutionSettings(), Now: time.Now(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := e.fake.Stores().Runs.Insert(context.Background(), run); err != nil {
		t.Fatal(err)
	}
	return run
}

func TestStackDeleteRefusedWithUnfinishedRunThenDeletesRuns(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	stack := e.createStack(t, "network")
	ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
	run := insertRun(t, e, stack)

	_, err := e.svc(operator).DeleteStack(ctx, e.user, ref)
	if err == nil {
		t.Fatal("deleted a stack with an unfinished run")
	}
	if found, _ := e.fake.Stores().Stacks.FindByID(ctx, ref); found == nil {
		t.Fatal("stack was deleted")
	}

	if err := run.Cancel(time.Now(), "test"); err != nil {
		t.Fatal(err)
	}
	if err := e.fake.Stores().Runs.Save(ctx, run); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc(operator).DeleteStack(ctx, e.user, ref); err != nil {
		t.Fatal(err)
	}
	if found, _ := e.fake.Stores().Stacks.FindByID(ctx, ref); found != nil {
		t.Fatal("stack still exists")
	}
	if found, _ := e.fake.Stores().Runs.FindByID(ctx, ref, run.ID()); found != nil {
		t.Fatal("run still exists")
	}
}

func TestListStacksWithLatestRun(t *testing.T) {
	e := newEnv(t)
	withRun := e.createStack(t, "with-run")
	e.createStack(t, "without-run")
	run := insertRun(t, e, withRun)

	overviews, err := e.svc(viewer).ListStacks(context.Background(), e.user, projectID)
	if err != nil {
		t.Fatal(err)
	}
	if len(overviews) != 2 {
		t.Fatalf("stacks = %d, want 2", len(overviews))
	}
	for _, o := range overviews {
		switch o.Stack.Name() {
		case "with-run":
			if o.LatestRun == nil || o.LatestRun.ID() != run.ID() {
				t.Fatalf("latest run of with-run = %v", o.LatestRun)
			}
		case "without-run":
			if o.LatestRun != nil {
				t.Fatalf("without-run has a latest run")
			}
		}
	}
}

func TestStackNotFoundThroughAnotherProject(t *testing.T) {
	e := newEnv(t)
	stack := e.createStack(t, "network")
	_, err := e.svc(operator).GetStack(context.Background(), e.user, store.StackRef{ProjectID: "project-2", StackID: stack.ID()})
	assertStatus(t, err, http.StatusNotFound, "")
}

func TestUserLockAndUnlock(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	stack := e.createStack(t, "network")
	ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}

	identity := &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), OrgID: orgID}
	_, err := e.svc(operator).LockStack(ctx, identity, ref, "maintenance")
	if err == nil {
		t.Fatal("an identity locked the stack")
	}

	locked, err := e.svc(operator).LockStack(ctx, e.user, ref, "maintenance")
	if err != nil {
		t.Fatal(err)
	}
	if locked.Lock() == nil {
		t.Fatal("stack is not locked")
	}
	_, err = e.svc(operator).LockStack(ctx, e.user, ref, "again")
	if err == nil {
		t.Fatal("locked an already locked stack")
	}
	unlocked, err := e.svc(operator).UnlockStack(ctx, e.user, ref)
	if err != nil {
		t.Fatal(err)
	}
	if unlocked.Lock() != nil {
		t.Fatal("stack is still locked")
	}
}

func TestForceUnlockFailsTheHoldingRun(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	stack := e.createStack(t, "network")
	ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
	run := insertRun(t, e, stack)
	if err := stack.LockForRun(run.ID(), time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := e.fake.Stores().Stacks.Save(ctx, stack); err != nil {
		t.Fatal(err)
	}

	unlocked, ended, err := e.svc(operator).ForceUnlockStack(ctx, e.user, ref)
	if err != nil {
		t.Fatal(err)
	}
	if unlocked.Lock() != nil {
		t.Fatal("stack is still locked")
	}
	if ended == nil || ended.Status() != models.RunStatusErrored {
		t.Fatalf("ended run = %v, want errored", ended)
	}
	stored, _ := e.fake.Stores().Runs.FindByID(ctx, ref, run.ID())
	if stored.Status() != models.RunStatusErrored {
		t.Fatalf("stored run status = %s", stored.Status())
	}
}
