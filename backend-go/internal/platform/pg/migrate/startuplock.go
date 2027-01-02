package migrate

import (
	"context"
	cryptorand "crypto/rand"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"os"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// LockTiming are the timings of the startup lock. The zero value is what the
// TypeScript backend uses; instances of both backends must agree on Heartbeat,
// because a lock whose heartbeat is older than three intervals is taken over.
type LockTiming struct {
	// AcquireTimeout is how long an instance waits for another one to finish migrating.
	AcquireTimeout time.Duration
	// Heartbeat is how often the holder refreshes heartbeat_updated_at.
	Heartbeat time.Duration
	// RetryDelay is the pause between acquisition attempts, before jitter.
	RetryDelay time.Duration
}

func (t LockTiming) withDefaults() LockTiming {
	if t.AcquireTimeout == 0 {
		t.AcquireTimeout = 5 * time.Minute
	}
	if t.Heartbeat == 0 {
		t.Heartbeat = 5 * time.Second
	}
	if t.RetryDelay == 0 {
		t.RetryDelay = 2 * time.Second
	}
	return t
}

func (t LockTiming) staleAfter() time.Duration { return 3 * t.Heartbeat }

// ensureStartupLockTable creates infisical_migrations_startup_lock and its single
// row. Instances booting together queue on the advisory lock the TypeScript
// backend takes for the same step.
func ensureStartupLockTable(ctx context.Context, db *pgxpool.Pool) error {
	tx, err := db.Begin(ctx)
	if err != nil {
		return fmt.Errorf("migrate: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, bootUpMigrationLock); err != nil {
		return fmt.Errorf("migrate: acquiring boot migration lock: %w", err)
	}
	_, err = tx.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS public.infisical_migrations_startup_lock (
			index serial PRIMARY KEY,
			is_locked integer,
			session_id varchar(255),
			node varchar(255),
			heartbeat_updated_at timestamptz
		)`)
	if err != nil {
		return fmt.Errorf("migrate: creating startup lock table: %w", err)
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO public.infisical_migrations_startup_lock (is_locked)
		SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM public.infisical_migrations_startup_lock)`)
	if err != nil {
		return fmt.Errorf("migrate: initializing startup lock table: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("migrate: commit: %w", err)
	}
	return nil
}

// withStartupLock runs work while holding the startup lock row, so only one
// instance (of either backend) migrates a database at a time. The holder
// refreshes a heartbeat; a holder that crashed is replaced once its heartbeat is stale.
func withStartupLock(ctx context.Context, logger *slog.Logger, db *pgxpool.Pool, timing LockTiming, work func(ctx context.Context) error) error {
	timing = timing.withDefaults()
	hostname, err := os.Hostname()
	if err != nil {
		return fmt.Errorf("migrate: reading the hostname: %w", err)
	}
	holder := lockHolder{
		db:        db,
		sessionID: cryptorand.Text(),
		node:      fmt.Sprintf("%s-%d", hostname, os.Getpid()),
	}

	if err := holder.acquire(ctx, logger, timing); err != nil {
		return err
	}

	heartbeatCtx, stopHeartbeat := context.WithCancel(ctx)
	var heartbeat sync.WaitGroup
	heartbeat.Go(func() { holder.heartbeat(heartbeatCtx, logger, timing.Heartbeat) })

	err = work(ctx)
	if err == nil {
		logger.InfoContext(ctx, "Migrations completed successfully")
	}

	stopHeartbeat()
	heartbeat.Wait()
	// The lock is released even when the boot was canceled while migrating.
	holder.release(context.WithoutCancel(ctx), logger)
	return err
}

type lockHolder struct {
	db        *pgxpool.Pool
	sessionID string
	node      string
}

func (h lockHolder) acquire(ctx context.Context, logger *slog.Logger, timing LockTiming) error {
	start := time.Now()
	for attempt := 1; ; attempt++ {
		acquired, err := h.tryAcquire(ctx, timing.staleAfter())
		if err != nil {
			return err
		}
		elapsed := time.Since(start)
		if acquired {
			logger.InfoContext(ctx, fmt.Sprintf("Startup lock acquired [sessionId=%s] [node=%s] [attempts=%d] [elapsedTime=%dms]",
				h.sessionID, h.node, attempt, elapsed.Milliseconds()))
			return nil
		}
		remaining := timing.AcquireTimeout - elapsed
		if remaining <= 0 {
			return fmt.Errorf("Failed to acquire startup lock within %dms timeout [attempts=%d] [elapsedTime=%dms]. Another instance may be running migrations.", //nolint:staticcheck // the TypeScript backend's message
				timing.AcquireTimeout.Milliseconds(), attempt, elapsed.Milliseconds())
		}
		retryDelay := min(jitter(timing.RetryDelay), remaining)
		logger.DebugContext(ctx, fmt.Sprintf("Startup lock not available, retrying in %dms [attempt=%d] [elapsedTime=%dms] [remainingTime=%dms] [node=%s]",
			retryDelay.Milliseconds(), attempt, elapsed.Milliseconds(), remaining.Milliseconds(), h.node))
		select {
		case <-ctx.Done():
			return fmt.Errorf("migrate: waiting for the startup lock: %w", ctx.Err())
		case <-time.After(retryDelay):
		}
	}
}

func (h lockHolder) tryAcquire(ctx context.Context, staleAfter time.Duration) (bool, error) {
	tag, err := h.db.Exec(ctx, `
		UPDATE public.infisical_migrations_startup_lock
		SET is_locked = 1, session_id = $1, node = $2, heartbeat_updated_at = NOW()
		WHERE is_locked = 0
			OR (is_locked = 1 AND (heartbeat_updated_at IS NULL
				OR heartbeat_updated_at < NOW() - $3 * INTERVAL '1 millisecond'))`,
		h.sessionID, h.node, staleAfter.Milliseconds())
	if err != nil {
		return false, fmt.Errorf("migrate: acquiring startup lock: %w", err)
	}
	return tag.RowsAffected() > 0, nil
}

func (h lockHolder) heartbeat(ctx context.Context, logger *slog.Logger, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		_, err := h.db.Exec(ctx, `
			UPDATE public.infisical_migrations_startup_lock SET heartbeat_updated_at = NOW()
			WHERE session_id = $1 AND node = $2 AND is_locked = 1`, h.sessionID, h.node)
		if err != nil && ctx.Err() == nil {
			logger.ErrorContext(ctx, "Failed to update heartbeat", slog.Any("error", err))
		}
	}
}

func (h lockHolder) release(ctx context.Context, logger *slog.Logger) {
	_, err := h.db.Exec(ctx, `
		UPDATE public.infisical_migrations_startup_lock
		SET is_locked = 0, session_id = NULL, node = NULL, heartbeat_updated_at = NULL
		WHERE session_id = $1 AND node = $2 AND is_locked = 1`, h.sessionID, h.node)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to release startup lock", slog.Any("error", err))
		return
	}
	logger.InfoContext(ctx, fmt.Sprintf("Startup lock released [sessionId=%s] [node=%s]", h.sessionID, h.node))
}

// jitter spreads a delay by up to 20% either way so waiting instances do not retry in step.
func jitter(d time.Duration) time.Duration {
	return d + time.Duration((rand.Float64()*2-1)*0.2*float64(d))
}
