package server

import (
	"context"
	"log/slog"
	"time"

	auditlogmodels "github.com/infisical/api/internal/domain/platform/auditlog/models"
	auditlogservice "github.com/infisical/api/internal/domain/platform/auditlog/service"
	auditlogstore "github.com/infisical/api/internal/domain/platform/auditlog/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	// The TypeScript backend drains on the same 5s schedule (audit-log-clickhouse-batch).
	auditLogDrainInterval = 5 * time.Second
	// daily-audit-log-cleanup runs at 03:30 UTC.
	auditLogPruneHour, auditLogPruneMinute = 3, 30
)

func init() {
	RegisterDomain(Domain{
		Name: "platform/auditlog",
		Build: func(ctx context.Context, w *Wiring) error {
			logger := w.Logger
			runner := pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) auditlogstore.Store { return auditlogstore.NewPostgres(c) })
			retention := auditlogservice.NewRetention(logger, runner)
			go runDaily(ctx, auditLogPruneHour, auditLogPruneMinute, func(ctx context.Context) {
				retention.PruneExpired(ctx, time.Now())
			})

			cfg := w.Infra.Config
			if cfg.ClickhouseAuditLogEnabled && cfg.ClickhouseURL != "" {
				// TODO(port): audit-log - ClickHouse storage is not ported. The buffer is left for
				// pods that can write to ClickHouse rather than stored in the wrong place.
				logger.ErrorContext(ctx, "audit-log: ClickHouse audit log storage is not implemented in the Go backend; this pod does not drain the audit log buffer")
				return nil
			}
			ingestion := auditlogservice.NewIngestion(logger, &auditlogservice.IngestionDeps{
				Buffer:          auditlog.NewBuffer(logger, w.Infra.Redis),
				Runner:          runner,
				Backend:         auditlogmodels.BackendPostgres,
				StorageDisabled: func(context.Context) bool { return cfg.DisableAuditLogStorage },
			})
			go runEvery(ctx, auditLogDrainInterval, func(ctx context.Context) {
				if err := ingestion.Drain(ctx); err != nil {
					logger.ErrorContext(ctx, "audit-log: drain failed", slog.Any("error", err))
				}
			})
			return nil
		},
		Mount: func(*Wiring) {},
	})
}

// runEvery calls work on an interval until ctx, the server's lifetime, ends. Runs never overlap.
func runEvery(ctx context.Context, interval time.Duration, work func(ctx context.Context)) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			work(ctx)
		}
	}
}

// runDaily calls work at hour:minute UTC every day until ctx ends.
func runDaily(ctx context.Context, hour, minute int, work func(ctx context.Context)) {
	for {
		now := time.Now().UTC()
		next := time.Date(now.Year(), now.Month(), now.Day(), hour, minute, 0, 0, time.UTC)
		if !next.After(now) {
			next = next.Add(24 * time.Hour)
		}
		timer := time.NewTimer(next.Sub(now))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			work(ctx)
		}
	}
}
