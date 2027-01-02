package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/service"
	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/store"
	foldercommittest "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// plain "decrypts" by returning the bytes, so tests store values in clear.
type plain struct{}

func (plain) Decrypt(b []byte) ([]byte, error) { return b, nil }

type world struct {
	scheduled  []service.TreeCheckpointJob
	delays     []time.Duration
	lockBusy   bool
	cleared    int
	names      map[string]string
	decryptErr error
}

func (w *world) Name(_ context.Context, _, id string) (string, error) { return w.names[id], nil }
func (w *world) ProjectDecrypter(context.Context, string) (service.Decrypter, error) {
	if w.decryptErr != nil {
		return nil, w.decryptErr
	}
	return plain{}, nil
}
func (w *world) ScheduleTreeCheckpoint(_ context.Context, job service.TreeCheckpointJob, delay time.Duration) error {
	w.scheduled = append(w.scheduled, job)
	w.delays = append(w.delays, delay)
	return nil
}
func (w *world) AcquireTreeCheckpoint(context.Context, uuid.UUID, time.Duration) (func(context.Context) error, error) {
	if w.lockBusy {
		return nil, errors.New("locked")
	}
	return func(context.Context) error { return nil }, nil
}
func (w *world) ClearTreeCheckpoint(context.Context, uuid.UUID) error { w.cleared++; return nil }

type fixture struct {
	svc   *service.Service
	store *foldercommittest.FakeStore
	world *world
	fx    foldercommittest.Fixtures
	env   foldercommittest.Env
}

func newFixture(t *testing.T, window int) *fixture {
	fake := foldercommittest.NewFakeStore()
	w := &world{names: map[string]string{}}
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: fake, Tx: pgtx.NewInMemoryRunner[store.Store](fake, fake.Snapshot),
		Actors: w, Ciphers: w, Queue: w, Locks: w, CheckpointWindow: window, TreeCheckpointWindow: window,
	})
	fx := foldercommittest.FakeFixtures(fake)
	return &fixture{svc: svc, store: fake, world: w, fx: fx, env: fx.NewEnv(t)}
}

func (f *fixture) secretVersion(secretID uuid.UUID, n int, value string) uuid.UUID {
	if secretID == uuid.Nil {
		secretID = uuid.New()
	}
	return f.store.AddSecretVersion(f.env.RootID, store.SecretVersion{SecretID: secretID, Version: n, Key: "KEY", EncryptedValue: []byte(value)}, true)
}

func (f *fixture) create(t *testing.T, changes ...models.Change) *models.Commit {
	t.Helper()
	c, err := f.svc.Create(t.Context(), nil, service.CreateInput{ActorType: "user", ActorID: "u1", FolderID: f.env.RootID, Changes: changes})
	require.NoError(t, err)
	return c
}

func TestDefaultMessage(t *testing.T) {
	a, b := uuid.New(), uuid.New()
	msg := models.DefaultMessage([]models.Change{models.AddSecret(a, false), models.AddSecret(b, false), models.AddFolder(a, false),
		models.AddSecret(a, true), models.DeleteFolder(a, b)})
	require.Equal(t, "Created 2 secrets and 1 folder, updated 1 secret, deleted 1 folder", *msg)
	require.Nil(t, models.DefaultMessage(nil))
	require.Equal(t, "Folder created", *models.Message("  Folder created ", nil))
}

func TestCreate_RecordsCommitWithActorNameAndCheckpoints(t *testing.T) {
	f := newFixture(t, 2)
	f.world.names["u1"] = "alice"
	v1 := f.secretVersion(uuid.Nil, 1, "x")
	c := f.create(t, models.AddSecret(v1, false))
	require.NotNil(t, c)
	require.Equal(t, "Created 1 secret", *c.Message)
	require.JSONEq(t, `{"id":"u1","name":"alice"}`, string(c.ActorMetadata))
	require.Len(t, f.store.Changes(c.ID), 1)
	require.Equal(t, 1, f.store.CheckpointCount(), "a folder's first commit is checkpointed")
	require.Equal(t, 1, f.store.TreeCheckpointCount(), "a root folder's first commit checkpoints the tree")
	require.Equal(t, []service.TreeCheckpointJob{{EnvID: f.env.EnvID}}, f.world.scheduled)

	f.create(t, models.AddSecret(f.secretVersion(uuid.Nil, 1, "y"), false))
	require.Equal(t, 1, f.store.CheckpointCount(), "within the window")
	f.create(t, models.AddSecret(f.secretVersion(uuid.Nil, 1, "z"), false))
	require.Equal(t, 2, f.store.CheckpointCount(), "window reached")
}

func TestCreate_DropsUpdatesThatChangedNothing(t *testing.T) {
	f := newFixture(t, 100)
	secretID := uuid.New()
	v1 := f.secretVersion(secretID, 1, "same")
	v2 := f.secretVersion(secretID, 2, "same")
	c, err := f.svc.Create(t.Context(), nil, service.CreateInput{ActorType: "user", ActorID: "u1", FolderID: f.env.RootID,
		Changes: []models.Change{models.AddSecret(v2, true)}})
	require.NoError(t, err)
	require.Nil(t, c)
	require.Empty(t, f.store.Commits())

	v3 := f.secretVersion(secretID, 3, "different")
	c = f.create(t, models.AddSecret(v2, true), models.AddSecret(v3, true), models.AddSecret(v1, false))
	require.Len(t, f.store.Changes(c.ID), 2)
	require.Equal(t, "Created 1 secret, updated 1 secret", *c.Message)

	kept, err := f.svc.Create(t.Context(), nil, service.CreateInput{ActorType: "platform", FolderID: f.env.RootID, Message: "Rolled back",
		Changes: []models.Change{models.AddSecret(v2, true)}, KeepUnchanged: true})
	require.NoError(t, err)
	require.Equal(t, "Rolled back", *kept.Message)
	require.JSONEq(t, `{}`, string(kept.ActorMetadata))
}

func TestCreate_RejectsUnknownFolderAndLeavesNoCommit(t *testing.T) {
	f := newFixture(t, 100)
	_, err := f.svc.Create(t.Context(), nil, service.CreateInput{ActorType: "user", FolderID: uuid.New(), Changes: []models.Change{models.AddSecret(uuid.New(), false)}})
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, 404, e.Status)
	require.Empty(t, f.store.Commits())
	require.Empty(t, f.world.scheduled)
}

func TestCreate_FailureRollsBackEverything(t *testing.T) {
	f := newFixture(t, 100)
	f.world.decryptErr = errors.New("kms down")
	secretID := uuid.New()
	f.secretVersion(secretID, 1, "a")
	v2 := f.secretVersion(secretID, 2, "b")
	_, err := f.svc.Create(t.Context(), nil, service.CreateInput{ActorType: "user", FolderID: f.env.RootID, Changes: []models.Change{models.AddSecret(v2, true)}})
	require.Error(t, err)
	require.Empty(t, f.store.Commits())
	require.Zero(t, f.store.CheckpointCount())
}

func TestCreate_DeletingAFolderRecordsTheDeletionOfItsContents(t *testing.T) {
	f := newFixture(t, 100)
	child, childV1 := f.fx.AddFolder(t, f.env, f.env.RootID, "api")
	grandchild, grandchildV1 := f.fx.AddFolder(t, f.env, child, "v1")
	secretV := f.store.AddSecretVersion(child, store.SecretVersion{SecretID: uuid.New(), Version: 1, Key: "K"}, true)

	f.create(t, models.AddFolder(childV1, false))
	_, err := f.svc.Create(t.Context(), nil, service.CreateInput{ActorType: "user", FolderID: child,
		Changes: []models.Change{models.AddFolder(grandchildV1, false), models.AddSecret(secretV, false)}})
	require.NoError(t, err)
	_, err = f.svc.Create(t.Context(), nil, service.CreateInput{ActorType: "user", FolderID: grandchild, Message: "empty",
		Changes: []models.Change{models.AddSecret(f.store.AddSecretVersion(grandchild, store.SecretVersion{SecretID: uuid.New(), Version: 1, Key: "G"}, true), false)}})
	require.NoError(t, err)

	deleted := f.create(t, models.DeleteFolder(childV1, child))
	require.Equal(t, "Deleted 1 folder", *deleted.Message)
	commits := f.store.Commits()
	nested := commits[len(commits)-2:]
	require.Equal(t, child, nested[0].FolderID)
	require.Equal(t, "Parent folder root deleted", *nested[0].Message)
	require.Len(t, f.store.Changes(nested[0].ID), 2)
	require.Equal(t, grandchild, nested[1].FolderID)
	require.Equal(t, "Parent folder api deleted", *nested[1].Message)
	for _, c := range f.store.Changes(nested[1].ID) {
		require.Equal(t, models.ChangeDelete, c.Type)
	}
}

func TestTreeCheckpointJob_RetriesWhenLocked(t *testing.T) {
	f := newFixture(t, 100)
	f.world.lockBusy = true
	require.NoError(t, f.svc.HandleTreeCheckpointJob(t.Context(), service.TreeCheckpointJob{EnvID: f.env.EnvID}))
	require.Equal(t, 1, f.world.scheduled[0].FailedToAcquireLockCount)
	require.GreaterOrEqual(t, f.world.delays[0], 5*time.Second)

	require.NoError(t, f.svc.HandleTreeCheckpointJob(t.Context(), service.TreeCheckpointJob{EnvID: f.env.EnvID, FailedToAcquireLockCount: 10}))
	require.Len(t, f.world.scheduled, 1, "gives up after ten attempts")
	require.Equal(t, 2, f.world.cleared)
	require.Zero(t, f.store.TreeCheckpointCount())
}

func TestTreeCheckpointJob_RespectsWindow(t *testing.T) {
	f := newFixture(t, 2)
	f.create(t, models.AddSecret(f.secretVersion(uuid.Nil, 1, "a"), false))
	require.Equal(t, 1, f.store.TreeCheckpointCount())
	require.NoError(t, f.svc.HandleTreeCheckpointJob(t.Context(), service.TreeCheckpointJob{EnvID: f.env.EnvID}))
	require.Equal(t, 1, f.store.TreeCheckpointCount())
	f.create(t, models.AddSecret(f.secretVersion(uuid.Nil, 1, "b"), false))
	f.create(t, models.AddSecret(f.secretVersion(uuid.Nil, 1, "c"), false))
	require.NoError(t, f.svc.HandleTreeCheckpointJob(t.Context(), service.TreeCheckpointJob{EnvID: f.env.EnvID}))
	require.Equal(t, 2, f.store.TreeCheckpointCount())
}
