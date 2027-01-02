package server

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	commitservice "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/service"
	commitstore "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

// FolderCommitServiceName provides *commitservice.Service: every write to a folder's secrets or subfolders
// records its folder commit through it.
const FolderCommitServiceName = "secretsmanager/foldercommit"

func init() {
	var svc *commitservice.Service
	RegisterDomain(Domain{
		Name: FolderCommitServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			cfg := w.Infra.Config
			checkpointWindow, err := strconv.Atoi(cfg.PITCheckpointWindow)
			if err != nil {
				return fmt.Errorf("PIT_CHECKPOINT_WINDOW: %w", err)
			}
			treeWindow, err := strconv.Atoi(cfg.PITTreeCheckpointWindow)
			if err != nil {
				return fmt.Errorf("PIT_TREE_CHECKPOINT_WINDOW: %w", err)
			}
			svc = commitservice.New(ctx, w.Logger, &commitservice.Deps{
				Store:                commitstore.NewPostgres(pgtx.PoolConn(db)),
				Tx:                   pgtx.NewRunner(db, commitstore.NewPostgres),
				Actors:               commitActors{db},
				Ciphers:              commitCiphers{w},
				Queue:                commitQueue{w},
				Locks:                commitLocks{w.Infra.KeyStore},
				CheckpointWindow:     checkpointWindow,
				TreeCheckpointWindow: treeWindow,
			})
			Provide(w, FolderCommitServiceName, svc)
			return nil
		},
		Start: func(_ context.Context, w *Wiring) error {
			return Resolve[queue.Queue](w, ProvidedQueue).StartWorker(queue.QueueFolderTreeCheckpoint, func(ctx context.Context, job *queue.Job) error {
				if job.Name != queue.JobCreateFolderTreeCheckpoint {
					return nil
				}
				var payload commitservice.TreeCheckpointJob
				if err := job.Decode(&payload); err != nil {
					return err
				}
				return svc.HandleTreeCheckpointJob(ctx, payload)
			}, queue.WorkerOptions{})
		},
	})
}

// TODO(port): user-accounts, machine-identities-core — read names through their services once they expose them.
type commitActors struct{ db pg.DB }

func (a commitActors) Name(ctx context.Context, actorType, actorID string) (string, error) {
	query := `SELECT username FROM users WHERE id::text = @id`
	if actorType == string(auth.ActorTypeIdentity) {
		query = `SELECT name FROM identities WHERE id::text = @id`
	}
	var name string
	err := a.db.Primary().QueryRow(ctx, query, pgx.NamedArgs{"id": actorID}).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find commit author").WithErrf("commitActors.Name(%s=%s): %w", actorType, actorID, err)
	}
	return name, nil
}

type commitCiphers struct{ w *Wiring }

func (c commitCiphers) ProjectDecrypter(ctx context.Context, projectID string) (commitservice.Decrypter, error) {
	return Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
}

type commitQueue struct{ w *Wiring }

// ScheduleTreeCheckpoint dedupes on the environment id; a retry after a lock failure gets its own job id.
func (q commitQueue) ScheduleTreeCheckpoint(ctx context.Context, job commitservice.TreeCheckpointJob, delay time.Duration) error {
	jobID := job.EnvID.String()
	if job.FailedToAcquireLockCount > 0 {
		jobID = fmt.Sprintf("%s-retry-%d-%d", job.EnvID, job.FailedToAcquireLockCount, time.Now().UnixMilli())
	}
	return Resolve[queue.Queue](q.w, ProvidedQueue).Enqueue(ctx, queue.QueueFolderTreeCheckpoint, queue.JobCreateFolderTreeCheckpoint, job,
		queue.JobOptions{JobID: jobID, Delay: delay, Backoff: &queue.Backoff{Type: queue.BackoffExponential, Delay: 3 * time.Second}})
}

type commitLocks struct{ keys keystore.KeyStore }

func (l commitLocks) AcquireTreeCheckpoint(ctx context.Context, envID uuid.UUID, ttl time.Duration) (func(context.Context) error, error) {
	lock, err := l.keys.AcquireLock(ctx, []string{keystore.PrefixFolderTreeCheckpoint(envID.String())}, ttl, nil)
	if err != nil {
		return nil, err
	}
	return lock.Release, nil
}

func (l commitLocks) ClearTreeCheckpoint(ctx context.Context, envID uuid.UUID) error {
	_, err := l.keys.DeleteItem(ctx, keystore.PrefixFolderTreeCheckpoint(envID.String()))
	return err
}
