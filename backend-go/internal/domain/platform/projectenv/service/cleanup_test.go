package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectenv/models"
	"github.com/infisical/api/internal/domain/platform/projectenv/service"
	"github.com/infisical/api/internal/domain/platform/projectenv/store"
	projectenvtest "github.com/infisical/api/internal/domain/platform/projectenv/testing"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

type cleanupBackend struct {
	cron.Job
	worker     queue.WorkerOptions
	enqueued   []queue.JobOptions
	enqueueErr error
}

func (b *cleanupBackend) Register(job cron.Job) error {
	b.Job = job
	return nil
}

func (b *cleanupBackend) StartWorker(name queue.Name, _ queue.JobHandler, opts queue.WorkerOptions) error {
	if name != queue.QueueProjectEnvHardDelete {
		return fmt.Errorf("unexpected worker: %s", name)
	}
	b.worker = opts
	return nil
}

func (b *cleanupBackend) Enqueue(_ context.Context, name queue.Name, job string, _ any, opts queue.JobOptions) error {
	if name != queue.QueueProjectEnvHardDelete || job != queue.JobProjectEnvHardDelete {
		return fmt.Errorf("unexpected queue/job: %s/%s", name, job)
	}
	b.enqueued = append(b.enqueued, opts)
	return b.enqueueErr
}

func insertEnvironment(t *testing.T, fake *projectenvtest.FakeStore, slug string, position int, deadline *time.Time) *models.Environment {
	t.Helper()
	env, err := fake.Insert(t.Context(), store.NewEnvironment{ProjectID: "project", Name: slug, Slug: slug, Position: position})
	require.NoError(t, err)
	if deadline != nil {
		env, err = fake.SoftDelete(t.Context(), env.ID(), env.ProjectID(), *deadline, deadline.Add(-time.Hour), store.DeletedBy{}, position)
		require.NoError(t, err)
		require.NotNil(t, env)
	}
	return env
}

func TestCleanupDiscovery(t *testing.T) {
	fake := projectenvtest.NewFakeStore()
	backend := &cleanupBackend{}
	cleanup := service.NewCleanup(slog.Default(), service.CleanupDeps{Environments: fake, Queue: backend})

	require.NoError(t, cleanup.Register(t.Context(), backend, backend, false, false))
	require.Equal(t, cron.JobProjectEnvHardDelete, backend.Name)
	require.Equal(t, "*/5 * * * *", backend.Pattern)
	require.False(t, backend.Disabled)
	require.Equal(t, 72*time.Hour, backend.RunHashTTL)
	require.Equal(t, 5*time.Minute, backend.HandlerTimeout)
	require.Equal(t, backend.HandlerTimeout, backend.LeaseDuration)
	require.Equal(t, queue.WorkerOptions{Concurrency: 3, Limiter: &queue.RateLimit{Max: 30, Duration: time.Minute}}, backend.worker)
	require.NoError(t, cleanup.Register(t.Context(), backend, backend, true, true))
	require.Equal(t, "* * * * *", backend.Pattern)
	require.True(t, backend.Disabled)

	require.NoError(t, cleanup.Discover(t.Context()))
	require.Empty(t, backend.enqueued)
	now := time.Now()
	var oldest *models.Environment
	for i := range 201 {
		env := insertEnvironment(t, fake, fmt.Sprint(i), i+1, new(now.Add(time.Duration(i-202)*time.Second)))
		if i == 0 {
			oldest = env
		}
	}
	backend.enqueueErr = errors.New("queue offline")
	require.ErrorIs(t, cleanup.Discover(t.Context()), backend.enqueueErr)
	require.Len(t, backend.enqueued, 200)
	require.Equal(t, int64(200), cleanup.LastDiscoveryCount())
	require.Equal(t, queue.JobOptions{JobID: "project-env-hard-delete-" + oldest.ID().String(), Attempts: 3,
		Backoff: &queue.Backoff{Type: queue.BackoffExponential, Delay: 5 * time.Second}}, backend.enqueued[0])
	require.Len(t, fake.All("project"), 201)
}

type cleanupEffects struct {
	orgID             uuid.UUID
	locked            bool
	lockErr, pruneErr error
	pruned            []store.PruneKind
	audited           []*models.Environment
}

func (e *cleanupEffects) AcquireDeleteLock(_ context.Context, _ string) (func(context.Context) error, error) {
	if e.lockErr != nil {
		return nil, e.lockErr
	}
	e.locked = true
	return func(context.Context) error { e.locked = false; return nil }, nil
}

func (e *cleanupEffects) FindProjectOrg(context.Context, string) (uuid.UUID, error) {
	return e.orgID, nil
}

func (e *cleanupEffects) PruneBatch(_ context.Context, _ uuid.UUID, kind store.PruneKind, batch int) (int, error) {
	e.pruned = append(e.pruned, kind)
	if batch != 5000 || !e.locked {
		return 0, errors.New("expected 5000 rows per batch under the lock")
	}
	if kind == store.SecretVersions && len(e.pruned) == 1 {
		return batch, nil
	}
	return 0, e.pruneErr
}

func (e *cleanupEffects) EnvironmentHardDeleted(_ context.Context, orgID uuid.UUID, env *models.Environment) error {
	if orgID != e.orgID || !e.locked {
		return errors.New("expected audit for the project's organization under the lock")
	}
	e.audited = append(e.audited, env)
	return nil
}

func TestCleanupWorker(t *testing.T) {
	for _, tc := range []string{"expired", "still in grace period", "live", "missing", "lock held", "prune fails"} {
		t.Run(tc, func(t *testing.T) {
			fake := projectenvtest.NewFakeStore()
			effects := &cleanupEffects{orgID: uuid.New()}
			cleanup := service.NewCleanup(slog.Default(), service.CleanupDeps{
				Environments: fake, Locks: effects, Projects: effects, Audit: effects,
				Tx: pgtx.NewInMemoryRunner(service.CleanupStores{Environments: fake, Secrets: effects}, fake.Snapshot),
			})
			deadline := new(time.Now().Add(-time.Hour))
			switch tc {
			case "still in grace period":
				deadline = new(time.Now().Add(time.Hour))
			case "live":
				deadline = nil
			case "lock held":
				effects.lockErr = errors.New("locked")
			case "prune fails":
				effects.pruneErr = errors.New("batch failed")
			}
			target := insertEnvironment(t, fake, "target", 1, deadline)
			next := insertEnvironment(t, fake, "next", 2, nil)
			envID := target.ID()
			if tc == "missing" {
				envID = uuid.New()
			}
			before := fake.All(target.ProjectID())
			payload, err := json.Marshal(map[string]string{"envId": envID.String(), "projectId": target.ProjectID()})
			require.NoError(t, err)
			err = cleanup.Process(t.Context(), &queue.Job{Payload: payload})
			if effects.pruneErr != nil {
				require.ErrorIs(t, err, effects.pruneErr)
			} else {
				require.NoError(t, err)
			}
			require.False(t, effects.locked)
			if tc != "expired" {
				require.Equal(t, before, fake.All(target.ProjectID()))
				require.Empty(t, effects.audited)
				if tc == "prune fails" {
					require.Equal(t, []store.PruneKind{store.SecretVersions, store.SecretVersions}, effects.pruned)
				} else {
					require.Empty(t, effects.pruned)
				}
				return
			}
			require.Equal(t, []store.PruneKind{store.SecretVersions, store.SecretVersions, store.SecretReferences, store.ApprovalSecretLinks, store.Secrets}, effects.pruned)
			require.Len(t, effects.audited, 1)
			require.Equal(t, envID, effects.audited[0].ID())
			rows := fake.All(target.ProjectID())
			require.Len(t, rows, 1)
			require.Equal(t, next.ID(), rows[0].ID)
			require.Equal(t, 1, rows[0].Position)
		})
	}
}
