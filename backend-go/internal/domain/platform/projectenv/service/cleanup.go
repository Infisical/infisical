package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectenv/models"
	"github.com/infisical/api/internal/domain/platform/projectenv/store"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

const (
	discoveryBatch  = 200
	pruneBatch      = 5000
	interBatchDelay = 10 * time.Millisecond
	DeleteLockTTL   = 30 * time.Minute
)

type CleanupLocks interface {
	AcquireDeleteLock(context.Context, string) (func(context.Context) error, error)
}

type CleanupProjects interface {
	FindProjectOrg(context.Context, string) (uuid.UUID, error)
}

type CleanupAudit interface {
	EnvironmentHardDeleted(context.Context, uuid.UUID, *models.Environment) error
}

type CleanupStores struct {
	Environments store.Store
	Secrets      interface {
		PruneBatch(context.Context, uuid.UUID, store.PruneKind, int) (int, error)
	}
}

type CleanupDeps struct {
	Environments interface {
		ListExpired(context.Context, time.Time, int) ([]*models.Environment, error)
		FindIncludingDeleted(context.Context, uuid.UUID) (*models.Environment, error)
	}
	Tx       pgtx.Runner[CleanupStores]
	Queue    queue.Producer
	Locks    CleanupLocks
	Projects CleanupProjects
	Audit    CleanupAudit
}

type Cleanup struct {
	deps               CleanupDeps
	logger             *slog.Logger
	lastDiscoveryCount atomic.Int64
}

func NewCleanup(logger *slog.Logger, deps CleanupDeps) *Cleanup {
	return &Cleanup{logger: logger, deps: deps}
}

type cleanupJob struct {
	EnvID     uuid.UUID `json:"envId"`
	ProjectID string    `json:"projectId"`
}

func (c *Cleanup) Register(ctx context.Context, crons cron.Registrar, workers interface {
	StartWorker(queue.Name, queue.JobHandler, queue.WorkerOptions) error
}, developmentMode, secondaryInstance bool) error {
	pattern := "*/5 * * * *"
	if developmentMode {
		c.logger.WarnContext(ctx, "Project environment hard-delete cron is in development mode.")
		pattern = "* * * * *"
	}
	if err := workers.StartWorker(queue.QueueProjectEnvHardDelete, c.Process, queue.WorkerOptions{
		Concurrency: 3, Limiter: &queue.RateLimit{Max: 30, Duration: time.Minute},
	}); err != nil {
		return err
	}
	return crons.Register(cron.Job{
		Name: cron.JobProjectEnvHardDelete, Pattern: pattern, Disabled: secondaryInstance,
		RunHashTTL: 72 * time.Hour, HandlerTimeout: 5 * time.Minute, LeaseDuration: 5 * time.Minute,
		Handler: c.Discover,
	})
}

func (c *Cleanup) LastDiscoveryCount() int64 { return c.lastDiscoveryCount.Load() }

func (c *Cleanup) Discover(ctx context.Context) error {
	environments, err := c.deps.Environments.ListExpired(ctx, time.Now(), discoveryBatch)
	if err != nil {
		return err
	}
	c.lastDiscoveryCount.Store(int64(len(environments)))
	if len(environments) > 0 {
		c.logger.InfoContext(ctx, "Enqueuing expired project environments", slog.Int("count", len(environments)))
	}
	var enqueueErr error
	for _, env := range environments {
		err := c.deps.Queue.Enqueue(ctx, queue.QueueProjectEnvHardDelete, queue.JobProjectEnvHardDelete,
			cleanupJob{EnvID: env.ID(), ProjectID: env.ProjectID()},
			queue.JobOptions{JobID: "project-env-hard-delete-" + env.ID().String(), Attempts: 3,
				Backoff: &queue.Backoff{Type: queue.BackoffExponential, Delay: 5 * time.Second}})
		enqueueErr = errors.Join(enqueueErr, err)
	}
	return enqueueErr
}

func (c *Cleanup) Process(ctx context.Context, job *queue.Job) (err error) {
	var target cleanupJob
	if err := job.Decode(&target); err != nil {
		return err
	}
	if target.EnvID == uuid.Nil || target.ProjectID == "" {
		return errors.New("project environment cleanup job requires envId and projectId")
	}
	logger := c.logger.With(slog.String("envId", target.EnvID.String()), slog.String("projectId", target.ProjectID))
	release, err := c.deps.Locks.AcquireDeleteLock(ctx, target.ProjectID)
	if err != nil {
		logger.WarnContext(ctx, "Could not acquire project environment lock; deferring cleanup to next discovery", slog.Any("error", err))
		return nil
	}
	defer func() {
		err = errors.Join(err, release(context.WithoutCancel(ctx)))
	}()

	env, err := c.deps.Environments.FindIncludingDeleted(ctx, target.EnvID)
	if err != nil || env == nil || env.ProjectID() != target.ProjectID || !env.IsExpired(time.Now()) {
		return err
	}
	orgID, err := c.deps.Projects.FindProjectOrg(ctx, target.ProjectID)
	if err != nil || orgID == uuid.Nil {
		return err
	}

	stats := make([]any, 0, 4)
	for _, kind := range []store.PruneKind{store.SecretVersions, store.SecretReferences, store.ApprovalSecretLinks, store.Secrets} {
		pruned, err := c.prune(ctx, env.ID(), kind)
		stats = append(stats, slog.Int(string(kind), pruned))
		if err != nil {
			logger.With(stats...).ErrorContext(ctx, "Project environment cleanup failed", slog.Any("error", err))
			return fmt.Errorf("pruning %s: %w", kind, err)
		}
	}
	var deleted *models.Environment
	err = c.deps.Tx.Run(ctx, func(ctx context.Context, st CleanupStores, _ *pgtx.Tx) error {
		var err error
		deleted, err = st.Environments.DeleteIfExpired(ctx, env.ID(), target.ProjectID, time.Now())
		if err != nil || deleted == nil {
			return err
		}
		return st.Environments.ClosePositionGap(ctx, target.ProjectID, deleted.Position())
	})
	if err != nil || deleted == nil {
		return err
	}
	if err := c.deps.Audit.EnvironmentHardDeleted(ctx, orgID, deleted); err != nil {
		return err
	}
	logger.With(stats...).InfoContext(ctx, "Hard-deleted project environment")
	return nil
}

func (c *Cleanup) prune(ctx context.Context, envID uuid.UUID, kind store.PruneKind) (int, error) {
	total := 0
	for {
		var count int
		err := c.deps.Tx.Run(ctx, func(ctx context.Context, st CleanupStores, _ *pgtx.Tx) error {
			var err error
			count, err = st.Secrets.PruneBatch(ctx, envID, kind, pruneBatch)
			return err
		})
		if err != nil {
			return total, err
		}
		total += count
		if count < pruneBatch {
			return total, nil
		}
		timer := time.NewTimer(interBatchDelay + time.Duration(rand.IntN(int(interBatchDelay/time.Millisecond)))*time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return total, context.Cause(ctx)
		case <-timer.C:
		}
	}
}
