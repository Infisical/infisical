package service_test

import (
	"context"
	"encoding/base64"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/domain/pam/pamsession/service"
	pamsessiontest "github.com/infisical/api/internal/domain/pam/pamsession/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/queue"
)

const projectID = "pam-project"

type fakePermission struct {
	admin    bool
	denyWith error
	checked  []service.Action
}

func (p *fakePermission) ProductMembership(context.Context, *auth.Identity, string) (bool, error) {
	return p.admin, nil
}

func (p *fakePermission) ResourcesAllowing(context.Context, *auth.Identity, string, service.Action) ([]uuid.UUID, []uuid.UUID, error) {
	return nil, nil, nil
}

func (p *fakePermission) AssertAccountAccess(_ context.Context, _ *auth.Identity, _ string, _ uuid.UUID, _ *uuid.UUID, action service.Action) error {
	p.checked = append(p.checked, action)
	return p.denyWith
}

type fixedProject struct{}

func (fixedProject) PamProjectID(context.Context, uuid.UUID) (string, error) { return projectID, nil }

type noFolder struct{}

func (noFolder) FindFolder(context.Context, uuid.UUID) (*uuid.UUID, bool, error) {
	return nil, true, nil
}

// fakeAccounts serves account for every id unless missing is set.
type fakeAccounts struct {
	account *service.Account
	missing bool
}

func (a *fakeAccounts) FindByID(_ context.Context, id uuid.UUID) (*service.Account, error) {
	if a.missing {
		return nil, nil
	}
	account := *a.account
	account.ID = id
	return &account, nil
}

func (a *fakeAccounts) FindByPath(context.Context, string, string, string) (*service.Account, bool, error) {
	if a.missing {
		return nil, true, nil
	}
	account := *a.account
	return &account, true, nil
}

func postgresAccount() *service.Account {
	return &service.Account{
		Name: "db", ProjectID: projectID, AccountType: "postgres",
		ConnectionDetails: map[string]any{"host": "db.internal", "port": float64(5432), "database": "app"},
		Credentials:       map[string]any{"username": "u", "password": "p"},
	}
}

type fakeGateways map[uuid.UUID]*service.GatewayStatus

func (g fakeGateways) FindGateway(_ context.Context, id uuid.UUID) (*service.GatewayStatus, error) {
	return g[id], nil
}

type plainKeys struct{}

func (plainKeys) Encrypt(_ context.Context, _ string, b []byte) ([]byte, error) {
	return append([]byte{}, b...), nil
}
func (plainKeys) Decrypt(_ context.Context, _ string, b []byte) ([]byte, error) {
	return append([]byte{}, b...), nil
}

type recorder struct {
	ended      []service.EndReason
	terminated []uuid.UUID
	cancelled  []service.CancelInput
}

func (r *recorder) SessionTerminated(_ context.Context, id uuid.UUID) {
	r.terminated = append(r.terminated, id)
}
func (r *recorder) CancelSession(_ context.Context, in service.CancelInput) {
	r.cancelled = append(r.cancelled, in)
}
func (r *recorder) Email(context.Context, uuid.UUID) (string, error) { return "a@b.c", nil }

type env struct {
	store    *pamsessiontest.FakeStore
	perm     *fakePermission
	rec      *recorder
	accounts *fakeAccounts
	gateways fakeGateways
	chunks   *pamsessiontest.FakeChunkStore
	audit    *auditRecorder
	counts   *keystore.MemoryKeyStore
	deps     *service.Deps
	svc      *service.Service
	now      time.Time
}

func (r *recorder) SessionEnded(_ context.Context, _ *models.Session, reason service.EndReason) {
	r.ended = append(r.ended, reason)
}

func newEnv(t *testing.T) *env {
	t.Helper()
	e := &env{store: pamsessiontest.NewFakeStore(), perm: &fakePermission{}, rec: &recorder{},
		accounts: &fakeAccounts{account: postgresAccount()}, gateways: fakeGateways{},
		now: time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)}
	e.store.AddProject(projectID, uuid.New())
	e.chunks = pamsessiontest.NewFakeChunkStore(e.store)
	e.audit = &auditRecorder{}
	e.counts = keystore.NewMemoryKeyStore()
	e.deps = &service.Deps{
		Store: e.store, Projects: fixedProject{}, Permission: e.perm, Accounts: noFolder{},
		AccountSecrets: e.accounts, GatewayDirectory: e.gateways,
		Keys: plainKeys{}, Events: e.rec, Gateways: e.rec, Users: e.rec, Audit: e.audit, Telemetry: e.rec,
		Chunks: e.chunks, RecordingConfigs: postgresRecordings{}, Counter: e.counts, Now: func() time.Time { return e.now },
	}
	e.svc = service.New(context.Background(), slog.New(slog.DiscardHandler), e.deps)
	return e
}

func (e *env) put(mod func(*models.Record)) models.Record {
	account := uuid.New()
	user := uuid.New()
	rec := models.Record{
		ID: uuid.New(), ProjectID: projectID, AccountID: &account, AccountType: "postgres", AccountName: "db",
		UserID: &user, ActorName: "a", ActorEmail: "a@b.c", Status: models.StatusActive,
		ExpiresAt: e.now.Add(time.Hour), CreatedAt: e.now, UpdatedAt: e.now,
	}
	if mod != nil {
		mod(&rec)
	}
	e.store.Put(rec)
	return rec
}

func userActor(id uuid.UUID) *auth.Identity {
	return &auth.Identity{Actor: auth.ActorTypeUser, ActorID: id, OrgID: uuid.New(), AuthMode: auth.AuthModeJWT}
}

func assertErr(t *testing.T, err error, status int, msg string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) {
		t.Fatalf("want errutil.Error %d %q, got %v", status, msg, err)
	}
	if e.Status != status || (msg != "" && e.Message != msg) {
		t.Fatalf("want %d %q, got %d %q", status, msg, e.Status, e.Message)
	}
}

func (e *env) assertUnchanged(t *testing.T, before models.Record) {
	t.Helper()
	after, _ := e.store.Get(before.ID)
	if after.Status != before.Status || (after.EndedAt == nil) != (before.EndedAt == nil) || len(after.EncryptedSessionKey) != len(before.EncryptedSessionKey) {
		t.Fatalf("session changed: before %+v after %+v", before, after)
	}
}

func TestGetRefusesMissingAndOtherProject(t *testing.T) {
	e := newEnv(t)
	_, err := e.svc.Get(context.Background(), userActor(uuid.New()), uuid.New())
	assertErr(t, err, 404, "Session not found")

	other := e.put(func(r *models.Record) { r.ProjectID = "other" })
	_, err = e.svc.Get(context.Background(), userActor(uuid.New()), other.ID)
	assertErr(t, err, 404, "Session not found")
	if len(e.perm.checked) != 0 {
		t.Fatal("permission checked before the lookup refused")
	}
}

func TestGetOrphanedSessionNeedsProductAdmin(t *testing.T) {
	e := newEnv(t)
	orphan := e.put(func(r *models.Record) { r.AccountID = nil })
	_, err := e.svc.Get(context.Background(), userActor(uuid.New()), orphan.ID)
	assertErr(t, err, 403, "Only a project admin can access a session whose account has been deleted")

	e.perm.admin = true
	if _, err := e.svc.Get(context.Background(), userActor(uuid.New()), orphan.ID); err != nil {
		t.Fatal(err)
	}
}

func TestGetChecksViewSessions(t *testing.T) {
	e := newEnv(t)
	s := e.put(nil)
	if _, err := e.svc.Get(context.Background(), userActor(uuid.New()), s.ID); err != nil {
		t.Fatal(err)
	}
	if len(e.perm.checked) != 1 || e.perm.checked[0] != service.ActionViewSessions {
		t.Fatalf("checked %v", e.perm.checked)
	}
}

func TestEndOwn(t *testing.T) {
	e := newEnv(t)
	s := e.put(nil)
	owner := userActor(*s.UserID)

	_, err := e.svc.EndOwn(context.Background(), userActor(uuid.New()), s.ID)
	assertErr(t, err, 404, "Session '"+s.ID.String()+"' not found")
	e.assertUnchanged(t, s)

	ended, err := e.svc.EndOwn(context.Background(), owner, s.ID)
	if err != nil || ended.AlreadyEnded {
		t.Fatalf("end: %v %+v", err, ended)
	}
	if got, _ := e.store.Get(s.ID); got.Status != models.StatusEnded {
		t.Fatalf("status %s", got.Status)
	}
	again, err := e.svc.EndOwn(context.Background(), owner, s.ID)
	if err != nil || !again.AlreadyEnded {
		t.Fatalf("second end: %v %+v", err, again)
	}
	if len(e.rec.ended) != 1 || e.rec.ended[0] != service.EndCompleted {
		t.Fatalf("telemetry %v", e.rec.ended)
	}
}

func TestEndOwnRefusesGatewaySession(t *testing.T) {
	e := newEnv(t)
	gw := uuid.New()
	s := e.put(func(r *models.Record) { r.GatewayID = &gw })
	_, err := e.svc.EndOwn(context.Background(), userActor(*s.UserID), s.ID)
	assertErr(t, err, 400, "Session '"+s.ID.String()+"' runs through a gateway, so it ends when you close it in the CLI")
	e.assertUnchanged(t, s)
}

func TestEndFromGatewayRequiresItsGateway(t *testing.T) {
	e := newEnv(t)
	gw := uuid.New()
	s := e.put(func(r *models.Record) { r.GatewayID = &gw })
	_, err := e.svc.EndFromGateway(context.Background(), uuid.New(), s.ID)
	assertErr(t, err, 404, "Session not found")
	e.assertUnchanged(t, s)

	ended, err := e.svc.EndFromGateway(context.Background(), gw, s.ID)
	if err != nil || ended.AlreadyEnded {
		t.Fatalf("end: %v %+v", err, ended)
	}
}

func TestTerminate(t *testing.T) {
	e := newEnv(t)
	gw := uuid.New()
	s := e.put(func(r *models.Record) { r.GatewayID = &gw })

	e.perm.denyWith = errutil.PermissionDenied("terminate-sessions", "pam-resource", []any{})
	_, err := e.svc.Terminate(context.Background(), userActor(uuid.New()), s.ID)
	assertErr(t, err, 403, "You are not allowed to terminate-sessions on pam-resource")
	e.assertUnchanged(t, s)
	if len(e.rec.terminated)+len(e.rec.cancelled) != 0 {
		t.Fatal("side effects on refusal")
	}

	e.perm.denyWith = nil
	actor := userActor(uuid.New())
	terminated, err := e.svc.Terminate(context.Background(), actor, s.ID)
	if err != nil || terminated.Status() != models.StatusTerminated {
		t.Fatalf("terminate: %v", err)
	}
	if len(e.rec.terminated) != 1 || len(e.rec.cancelled) != 1 || e.rec.cancelled[0].ActorEmail != "a@b.c" {
		t.Fatalf("side effects %+v", e.rec)
	}

	after, _ := e.store.Get(s.ID)
	_, err = e.svc.Terminate(context.Background(), actor, s.ID)
	assertErr(t, err, 400, "Session is not active")
	e.assertUnchanged(t, after)
}

func TestCredentialsForGateway(t *testing.T) {
	e := newEnv(t)
	gw := uuid.New()
	s := e.put(func(r *models.Record) { r.GatewayID = &gw; r.Status = models.StatusStarting })

	_, err := e.svc.CredentialsForGateway(context.Background(), uuid.New(), uuid.New(), s.ID)
	assertErr(t, err, 404, "Session not found")
	e.assertUnchanged(t, s)

	e.accounts.missing = true
	_, err = e.svc.CredentialsForGateway(context.Background(), gw, uuid.New(), s.ID)
	assertErr(t, err, 404, "Account not found")
	e.assertUnchanged(t, s)
	e.accounts.missing = false

	first, err := e.svc.CredentialsForGateway(context.Background(), gw, uuid.New(), s.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !first.Started || first.Recording == nil || first.Recording.UploadToken == "" || first.Recording.StorageBackend != models.StoragePostgres {
		t.Fatalf("first fetch %+v", first.Recording)
	}
	if got, _ := e.store.Get(s.ID); got.Status != models.StatusActive || len(got.EncryptedSessionKey) == 0 {
		t.Fatalf("not activated: %+v", got)
	}

	again, err := e.svc.CredentialsForGateway(context.Background(), gw, uuid.New(), s.ID)
	if err != nil {
		t.Fatal(err)
	}
	if again.Started || again.Recording.UploadToken != "" || again.Recording.SessionKey != first.Recording.SessionKey {
		t.Fatalf("re-fetch %+v", again.Recording)
	}
	if _, err := base64.StdEncoding.DecodeString(again.Recording.SessionKey); err != nil {
		t.Fatal(err)
	}
}

func TestCredentialsRefuseExpiredSession(t *testing.T) {
	e := newEnv(t)
	gw := uuid.New()
	s := e.put(func(r *models.Record) { r.GatewayID = &gw; r.ExpiresAt = e.now.Add(-time.Minute) })
	if _, err := e.svc.CredentialsForGateway(context.Background(), gw, uuid.New(), s.ID); err == nil {
		t.Fatal("expired session served")
	}
	e.assertUnchanged(t, s)
}

type queued struct {
	name string
	opts queue.JobOptions
}

type fakeQueue struct{ jobs []queued }

func (q *fakeQueue) Enqueue(_ context.Context, _ queue.Name, name string, _ any, opts queue.JobOptions) error {
	q.jobs = append(q.jobs, queued{name: name, opts: opts})
	return nil
}

func TestScheduleExpiration(t *testing.T) {
	e := newEnv(t)
	q := &fakeQueue{}
	e.deps.Queue = q
	id := uuid.New()
	if err := e.svc.ScheduleExpiration(context.Background(), id, e.now.Add(-time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.ScheduleExpiration(context.Background(), id, e.now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if len(q.jobs) != 2 || q.jobs[0].opts.JobID != "pam-session-expiration-"+id.String() || q.jobs[0].opts.Delay != 0 || q.jobs[1].opts.Delay != time.Hour {
		t.Fatalf("jobs %+v", q.jobs)
	}
}

func TestExpireEndsLiveSessionOnce(t *testing.T) {
	e := newEnv(t)
	gw := uuid.New()
	identity := uuid.New()
	s := e.put(func(r *models.Record) { r.GatewayID = &gw; r.UserID = nil; r.IdentityID = &identity; r.ActorEmail = "" })
	ended, err := e.svc.Expire(context.Background(), s.ID)
	if err != nil || ended == nil {
		t.Fatalf("expire: %v", err)
	}
	if got, _ := e.store.Get(s.ID); got.Status != models.StatusEnded {
		t.Fatalf("status %s", got.Status)
	}
	if len(e.rec.cancelled) != 1 || e.rec.cancelled[0].Actor != (models.Owner{Kind: models.OwnerIdentity, ID: identity}) || e.rec.cancelled[0].ActorEmail != "a" {
		t.Fatalf("cancelled %+v", e.rec.cancelled)
	}
	again, err := e.svc.Expire(context.Background(), s.ID)
	if err != nil || again != nil || len(e.rec.cancelled) != 1 {
		t.Fatalf("second expire: %v %v", again, err)
	}
	if len(e.rec.ended) != 1 || e.rec.ended[0] != service.EndExpired {
		t.Fatalf("telemetry %v", e.rec.ended)
	}
}
