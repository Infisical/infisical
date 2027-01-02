// Package service records folder commits and keeps the checkpoints that make a folder's history cheap to
// replay. Every write to a folder's secrets or subfolders goes through Create, inside the writer's
// transaction: it drops secret updates that changed nothing, records the commit, records the deletion of the
// contents of any folder the commit deleted, checkpoints the folder every CheckpointWindow commits and
// schedules a checkpoint of the environment's folder tree.
// Spec: backend/src/services/folder-commit/folder-commit-service.ts and folder-commit-queue.ts.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Actors names commit authors: a user's username or an identity's name, empty when unknown.
type Actors interface {
	Name(ctx context.Context, actorType, actorID string) (string, error)
}

type Decrypter interface {
	Decrypt(cipherText []byte) ([]byte, error)
}

// Ciphers opens the project's secret manager data key.
type Ciphers interface {
	ProjectDecrypter(ctx context.Context, projectID string) (Decrypter, error)
}

// TreeCheckpointJob is the payload of the folder-tree-checkpoint queue job.
type TreeCheckpointJob struct {
	EnvID                    uuid.UUID  `json:"envId"`
	FailedToAcquireLockCount int        `json:"failedToAcquireLockCount,omitempty"`
	FolderCommitID           *uuid.UUID `json:"folderCommitId,omitempty"`
}

type Queue interface {
	ScheduleTreeCheckpoint(ctx context.Context, job TreeCheckpointJob, delay time.Duration) error
}

// Locks serialises tree checkpoints of one environment across pods.
type Locks interface {
	AcquireTreeCheckpoint(ctx context.Context, envID uuid.UUID, ttl time.Duration) (release func(context.Context) error, err error)
	ClearTreeCheckpoint(ctx context.Context, envID uuid.UUID) error
}

type Deps struct {
	Store   store.Store
	Tx      pgtx.Runner[store.Store]
	Actors  Actors
	Ciphers Ciphers
	Queue   Queue
	Locks   Locks
	// CheckpointWindow and TreeCheckpointWindow are PIT_CHECKPOINT_WINDOW and PIT_TREE_CHECKPOINT_WINDOW.
	CheckpointWindow     int
	TreeCheckpointWindow int
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

// run joins the caller's transaction, or opens one when tx is nil.
func (s *Service) run(ctx context.Context, tx *pgtx.Tx, work func(ctx context.Context, st store.Store, tx *pgtx.Tx) error) error {
	if tx != nil {
		return s.deps.Tx.Within(tx).Run(ctx, work)
	}
	return s.deps.Tx.Run(ctx, work)
}
