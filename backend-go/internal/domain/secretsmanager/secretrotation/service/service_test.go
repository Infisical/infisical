package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/service"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/store"
	rotationtest "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/testing"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}

type allow struct{}

func (allow) Can(string, string, map[string]any) bool     { return true }
func (allow) Assert(string, string, map[string]any) error { return nil }
func (allow) SecretsPermission(context.Context, *auth.Identity, string) (service.Ability, error) {
	return allow{}, nil
}

type fakes struct {
	store         *rotationtest.FakeStore
	planAllowed   bool
	lockHeld      bool
	limitErr      error
	alertIDs      []string
	deletedAlerts []string
	enqueued      []service.RotationJob
	failures      []service.FailedRotation
	audits        []auditlog.RecordInput
	admins        *service.ProjectAdmins
	notifications []service.FailureNotification
	secrets       *fakeSecrets
	providers     *fakeProviders
	outcomes      []string
	statusChanges []string
}

func (f *fakes) RecordOutcome(_ context.Context, t models.Type, success, attemptsExhausted bool) {
	f.outcomes = append(f.outcomes, fmt.Sprintf("%s success=%t exhausted=%t", t, success, attemptsExhausted))
}

func (f *fakes) RecordStatusChange(_ context.Context, t models.Type, newStatus string) {
	f.statusChanges = append(f.statusChanges, string(t)+" "+newStatus)
}

func (f *fakes) HasSecretRotation(context.Context, uuid.UUID) bool { return f.planAllowed }

func (f *fakes) Encrypt(_ context.Context, _ string, plaintext []byte) ([]byte, error) {
	return plaintext, nil
}

func (f *fakes) Decrypt(_ context.Context, _ string, ciphertext []byte) ([]byte, error) {
	return ciphertext, nil
}

func (f *fakes) FindByPath(_ context.Context, projectID, environment, secretPath string) (*models.Location, error) {
	id := folderID
	if environment != "dev" || secretPath != "/" {
		id = uuid.NewSHA1(folderID, []byte(environment+secretPath))
	}
	return &models.Location{ProjectID: projectID, EnvSlug: environment, FolderID: id, FolderPath: secretPath}, nil
}

func (f *fakes) DeleteForResourceIDs(_ context.Context, _ *pgtx.Tx, ids []string) error {
	f.deletedAlerts = append(f.deletedAlerts, ids...)
	return nil
}

func (f *fakes) ListRotationResourceIDs(_ context.Context, after *string, limit int) ([]string, error) {
	start := 0
	if after != nil {
		for i, id := range f.alertIDs {
			if id == *after {
				start = i + 1
			}
		}
	}
	end := min(start+limit, len(f.alertIDs))
	return f.alertIDs[start:end], nil
}

func (f *fakes) ConnectForProject(_ context.Context, _ *auth.Identity, apps []string, id uuid.UUID, _ string) (*models.Connection, error) {
	return &models.Connection{ID: id, Name: "conn", App: apps[0], OrgID: actor.OrgID}, nil
}

func (f *fakes) UsesSecretsV2(context.Context, string) (bool, error) { return true, nil }

func (f *fakes) AssertRotationsWithin(_ context.Context, _ uuid.UUID, _ int, _ func(int) string) error {
	return f.limitErr
}

func (f *fakes) IsRotating(context.Context, uuid.UUID) (bool, error) { return f.lockHeld, nil }

func (f *fakes) LockRotation(context.Context, uuid.UUID) (func(), error) {
	if f.lockHeld {
		return nil, service.ErrLockHeld
	}
	return func() {}, nil
}

func (f *fakes) EnqueueRotation(_ context.Context, job service.RotationJob, _ *time.Time) error {
	f.enqueued = append(f.enqueued, job)
	return nil
}

func (f *fakes) EnqueueFailureNotification(_ context.Context, rotation service.FailedRotation) error {
	f.failures = append(f.failures, rotation)
	return nil
}

func (f *fakes) Record(_ context.Context, _ *auth.Identity, in *auditlog.RecordInput) {
	f.audits = append(f.audits, *in)
}

func (f *fakes) ProjectAdmins(context.Context, string) (*service.ProjectAdmins, error) {
	return f.admins, nil
}

func (f *fakes) NotifyRotationFailed(_ context.Context, notifications []service.FailureNotification) error {
	f.notifications = append(f.notifications, notifications...)
	return nil
}

var (
	folderID  = uuid.New()
	projectID = "project-1"
	now       = time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
)

func newService(t *testing.T) (*service.Service, *fakes) {
	t.Helper()
	f := &fakes{store: rotationtest.NewFakeStore(), planAllowed: true, secrets: newFakeSecrets(), providers: &fakeProviders{}}
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: f.store,
		Runner: pgtx.NewInMemoryRunner[store.Store](f.store, func() func() {
			return func() {}
		}),
		Permissions: allow{}, License: f, Cipher: f, Folders: f, Alerts: f,
		Connections: f, Projects: f, Limits: f, Locks: f, Queue: f, Audit: f, Notifier: f, Metrics: f,
		Secrets: f.secrets, Providers: f.providers,
		Clock: models.Clock{Now: func() time.Time { return now }},
	})
	return svc, f
}

func seed(t *testing.T, f *fakes, lastRotatedAt time.Time) *models.Rotation {
	t.Helper()
	mapping, err := models.ParseSecretsMapping([]byte(`{"username":"DB_USER","password":"DB_PASSWORD"}`))
	if err != nil {
		t.Fatal(err)
	}
	r, err := f.store.Create(t.Context(), models.Restore(models.Record{
		ID: uuid.New(), Name: "rotation-1", Type: models.TypePostgresCredentials,
		Parameters: json.RawMessage(`{"username1":"a","username2":"b"}`), SecretsMapping: mapping,
		EncryptedGeneratedCredentials: []byte(`[{"username":"a","password":"p"}]`), IsAutoRotationEnabled: true,
		RotationInterval: 30, Status: models.StatusSuccess, LastRotationAttemptedAt: lastRotatedAt, LastRotatedAt: lastRotatedAt,
		Location:   models.Location{ProjectID: projectID, EnvSlug: "dev", FolderID: folderID, FolderPath: "/"},
		Connection: models.Connection{ID: uuid.New(), Name: "conn", App: "postgres", OrgID: actor.OrgID},
	}))
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func statusOf(err error) int {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Status
	}
	return 0
}

func TestRotateSecrets_LockHeldAnswersInProgressAndChangesNothing(t *testing.T) {
	svc, f := newService(t)
	r := seed(t, f, now.Add(-time.Hour))
	f.lockHeld = true
	before := f.store.Snapshot()

	_, err := svc.RotateSecrets(t.Context(), actor, models.TypePostgresCredentials, r.ID())

	if statusOf(err) != 400 || !strings.Contains(err.Error(), "in progress") {
		t.Fatalf("want the in-progress 400, got %v", err)
	}
	if len(f.enqueued)+len(f.failures)+len(f.audits) != 0 {
		t.Fatalf("a run that lost the lock must have no effects: %+v", f)
	}
	if after := f.store.Snapshot(); after[r.ID()].Status != before[r.ID()].Status || after[r.ID()].UpdatedAt != before[r.ID()].UpdatedAt {
		t.Fatal("the rotation changed")
	}
}

func TestRotateSecrets_PlanRestriction(t *testing.T) {
	svc, f := newService(t)
	r := seed(t, f, now)
	f.planAllowed = false

	_, err := svc.RotateSecrets(t.Context(), actor, models.TypePostgresCredentials, r.ID())

	if statusOf(err) != 400 || !strings.Contains(err.Error(), "Failed to rotate secret rotation secrets due to plan restriction") {
		t.Fatalf("want the plan error, got %v", err)
	}
}

func TestDelete_ReapsAlertsWithTheRotation(t *testing.T) {
	svc, f := newService(t)
	r := seed(t, f, now)

	if _, err := svc.Delete(t.Context(), actor, service.DeleteInput{Type: models.TypePostgresCredentials, ID: r.ID()}); err != nil {
		t.Fatal(err)
	}

	if len(f.deletedAlerts) != 1 || f.deletedAlerts[0] != r.ID().String() {
		t.Fatalf("want the rotation's alerts deleted, got %v", f.deletedAlerts)
	}
	if _, ok := f.store.Snapshot()[r.ID()]; ok {
		t.Fatal("the rotation was not deleted")
	}
}

func TestDelete_WrongTypeIsBadRequestAndKeepsTheRotation(t *testing.T) {
	svc, f := newService(t)
	r := seed(t, f, now)

	_, err := svc.Delete(t.Context(), actor, service.DeleteInput{Type: models.TypeMySQLCredentials, ID: r.ID()})

	if statusOf(err) != 400 {
		t.Fatalf("want 400, got %v", err)
	}
	if _, ok := f.store.Snapshot()[r.ID()]; !ok || len(f.deletedAlerts) != 0 {
		t.Fatal("a rejected delete changed state")
	}
}

func TestReapOrphanedAlerts(t *testing.T) {
	svc, f := newService(t)
	live := seed(t, f, now)
	orphan := uuid.NewString()
	f.alertIDs = []string{orphan, strings.ToUpper(live.ID().String()), "not-a-uuid"}

	if err := svc.ReapOrphanedAlerts(t.Context()); err != nil {
		t.Fatal(err)
	}

	if strings.Join(f.deletedAlerts, ",") != orphan+",not-a-uuid" {
		t.Fatalf("want only the orphans reaped, got %v", f.deletedAlerts)
	}
}

func TestReapOrphanedAlerts_NothingOrphaned(t *testing.T) {
	svc, f := newService(t)
	live := seed(t, f, now)
	f.alertIDs = []string{live.ID().String()}

	if err := svc.ReapOrphanedAlerts(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(f.deletedAlerts) != 0 {
		t.Fatalf("deleted %v", f.deletedAlerts)
	}
}

func TestCreate_RejectedAtTheCapChangesNothing(t *testing.T) {
	svc, f := newService(t)
	f.limitErr = errutil.BadRequest("Project already has the maximum of 1 secret rotations. Delete secret rotations you no longer use before creating another.")
	mapping, _ := models.ParseSecretsMapping([]byte(`{"username":"U","password":"P"}`))

	_, err := svc.Create(t.Context(), actor, service.CreateInput{
		Type: models.TypePostgresCredentials, Name: "new", ProjectID: projectID, Environment: "dev", SecretPath: "/",
		ConnectionID: uuid.New(), Parameters: json.RawMessage(`{"username1":"a","username2":"b"}`),
		SecretsMapping: mapping, RotationInterval: 30, IsAutoRotationEnabled: true,
	})

	if err != f.limitErr {
		t.Fatalf("want the limit error, got %v", err)
	}
	if len(f.store.Snapshot()) != 0 {
		t.Fatal("a rejected create stored a rotation")
	}
}

func TestRunRotationJob_SkipsDeletedAndAlreadyRotated(t *testing.T) {
	svc, f := newService(t)
	r := seed(t, f, now)

	if err := svc.RunRotationJob(t.Context(), service.RotationJob{RotationID: uuid.New(), QueuedAt: now}, service.JobAttempt{Number: 1, MaxAttempts: 5}); err != nil {
		t.Fatalf("a deleted rotation must be skipped, got %v", err)
	}
	if err := svc.RunRotationJob(t.Context(), service.RotationJob{RotationID: r.ID(), QueuedAt: now.Add(-time.Minute)}, service.JobAttempt{Number: 1, MaxAttempts: 5}); err != nil {
		t.Fatalf("a rotation rotated since queued must be skipped, got %v", err)
	}
	if len(f.audits)+len(f.failures) != 0 {
		t.Fatal("a skipped job had effects")
	}
}

func TestNotifyFailure(t *testing.T) {
	svc, f := newService(t)
	userID, orgID := uuid.New(), uuid.New()
	failed := service.FailedRotation{ID: uuid.New(), Name: "db", Type: string(models.TypePostgresCredentials), ProjectID: projectID}

	if err := svc.NotifyFailure(t.Context(), failed); err != nil || len(f.notifications) != 0 {
		t.Fatalf("a deleted project has nobody to notify: %v %v", err, f.notifications)
	}

	f.admins = &service.ProjectAdmins{OrgID: orgID, UserIDs: []uuid.UUID{userID}}
	if err := svc.NotifyFailure(t.Context(), failed); err != nil {
		t.Fatal(err)
	}
	want := service.FailureNotification{
		UserID: userID, OrgID: orgID, Title: "Secret Rotation Failed",
		Body: "Your **PostgreSQL Credentials** rotation **db** failed to rotate.",
		Link: "/organizations/" + orgID.String() + "/projects/secret-management/" + projectID + "/overview",
	}
	if len(f.notifications) != 1 || f.notifications[0] != want {
		t.Fatalf("got %+v", f.notifications)
	}
}
