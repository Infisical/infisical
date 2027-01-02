// Package service moves recorded audit logs into storage and keeps the storage in shape.
// Spec: backend/src/domains/platform/audit-log-storage/ee/services/{audit-log-ingestion,audit-log-storage}.
package service

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlog/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	drainBatchSize = 10_000
	// Past this the buffer is backing up and Redis' MAXLEN cap risks dropping the oldest entries.
	maxEntriesPerDrain = 50_000

	pruneBatchSize              = 10_000
	pruneMaxConsecutiveFailures = 3
	prunePause                  = 10 * time.Millisecond
)

// DrainBuffer is the recording buffer as ingestion uses it.
type DrainBuffer interface {
	WhileHoldingDrainLock(ctx context.Context, work func(ctx context.Context) error) (held bool, err error)
	Collect(ctx context.Context, batchSize, maxEntries int) (entries []auditlog.BufferedEntry, lastID string, err error)
	TrimThrough(ctx context.Context, lastID string) error
}

// Consumer receives every stored batch (log streams). It must be idempotent on the log id and
// take every log LogFromBufferedEntry can produce: a batch it refuses is retried whole.
type Consumer interface {
	Name() string
	Deliver(ctx context.Context, logs []*models.Log) error
}

type IngestionDeps struct {
	Buffer DrainBuffer
	Runner pgtx.Runner[store.Store]
	// Backend is the storage the Runner's store writes to.
	Backend   models.Backend
	Consumers []Consumer
	// StorageDisabled is read per batch: with it on nothing is stored, but consumers still get the batch.
	StorageDisabled func(ctx context.Context) bool
}

// Ingestion drains the recording buffer into storage.
type Ingestion struct {
	logger *slog.Logger
	deps   *IngestionDeps
}

func NewIngestion(logger *slog.Logger, deps *IngestionDeps) *Ingestion {
	return &Ingestion{logger: logger.With(slog.String("service", "auditlog-ingestion")), deps: deps}
}

// Drain stores what is in the buffer, hands it to the consumers, then trims it. A failed store or
// delivery leaves the buffer as it was, so the next drain retries the same batch. Another pod
// draining is not an error: the next tick picks up what is left.
func (s *Ingestion) Drain(ctx context.Context) error {
	_, err := s.deps.Buffer.WhileHoldingDrainLock(ctx, s.drainOnce)
	return err
}

func (s *Ingestion) drainOnce(ctx context.Context) error {
	entries, lastID, err := s.deps.Buffer.Collect(ctx, drainBatchSize, maxEntriesPerDrain)
	if err != nil {
		return err
	}
	if len(entries) == 0 || lastID == "" {
		return nil
	}
	if len(entries) >= maxEntriesPerDrain {
		s.logger.WarnContext(ctx, "audit-log: buffer backlog hit the collection ceiling; the oldest entries risk being dropped by the Redis MAXLEN cap",
			slog.Int("collected", len(entries)), slog.Int("maxEntries", maxEntriesPerDrain))
	}

	// One corrupt entry is skipped, never allowed to sink the batch.
	logs := make([]*models.Log, 0, len(entries))
	for _, entry := range entries {
		log, err := models.LogFromBufferedEntry(entry.Data, s.deps.Backend)
		if err != nil {
			s.logger.ErrorContext(ctx, "audit-log: skipping unreadable audit log buffer entry", slog.Any("error", err))
			continue
		}
		logs = append(logs, log)
	}

	if len(logs) > 0 {
		if !s.deps.StorageDisabled(ctx) {
			err := s.deps.Runner.Run(ctx, func(ctx context.Context, stores store.Store, _ *pgtx.Tx) error {
				return stores.InsertBatch(ctx, logs)
			})
			if err != nil {
				return errors.Join(errors.New("store audit logs; the buffer is left untrimmed so the batch is retried"), err)
			}
		}
		for _, consumer := range s.deps.Consumers {
			if err := consumer.Deliver(ctx, logs); err != nil {
				return errors.Join(errors.New("audit log consumer "+consumer.Name()+" refused the batch; the buffer is left untrimmed so it is retried"), err)
			}
		}
		s.logger.InfoContext(ctx, "audit-log: batch processed audit logs",
			slog.Int("inserted", len(logs)), slog.Int("dropped", len(entries)-len(logs)), slog.String("backend", string(s.deps.Backend)))
	}
	// Also when every entry was skipped, so they do not pile up.
	return s.deps.Buffer.TrimThrough(ctx, lastID)
}

// Retention deletes expired logs.
type Retention struct {
	logger *slog.Logger
	runner pgtx.Runner[store.Store]
	pause  time.Duration
}

func NewRetention(logger *slog.Logger, runner pgtx.Runner[store.Store]) *Retention {
	return &Retention{logger: logger.With(slog.String("service", "auditlog-retention")), runner: runner, pause: prunePause}
}

// PruneExpired deletes every log that expired before now, one short transaction per batch so a
// big backlog never holds a connection or lock for long. It gives up after a few failures in a
// row; the next run picks up the rest.
func (s *Retention) PruneExpired(ctx context.Context, now time.Time) {
	s.logger.InfoContext(ctx, "daily-resource-cleanup: audit log started")
	consecutiveFailures := 0
	for ctx.Err() == nil {
		deleted := 0
		err := s.runner.Run(ctx, func(ctx context.Context, stores store.Store, _ *pgtx.Tx) error {
			var err error
			deleted, err = stores.DeleteExpired(ctx, now, pruneBatchSize)
			return err
		})
		if err != nil {
			consecutiveFailures++
			s.logger.ErrorContext(ctx, "Failed to delete audit log on pruning", slog.Any("error", err))
			if consecutiveFailures >= pruneMaxConsecutiveFailures {
				break
			}
		} else {
			consecutiveFailures = 0
			if deleted == 0 {
				break
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(s.pause):
		}
	}
	s.logger.InfoContext(ctx, "daily-resource-cleanup: audit log completed")
}
