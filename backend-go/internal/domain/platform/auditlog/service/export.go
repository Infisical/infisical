package service

import (
	"context"
	"errors"
	"time"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	exportPlanRefusal = "Failed to export audit logs due to plan restriction. Upgrade your plan to export audit logs."
	// ExportTimeoutMessage is what a caller sees when an export runs past ExportDeadline.
	ExportTimeoutMessage = "Failed to export audit logs due to timeout. Add more search filters."

	// ExportMaxRows is the count's ceiling too, so a count of "10,000+" means the file was cut to the newest 10,000.
	ExportMaxRows   = models.MatchCountCap
	exportBatchSize = 1000
	// ExportDeadline covers every read and write of one export, so a slow filter fails instead of
	// holding a connection.
	ExportDeadline = 60 * time.Second
)

// ExportResult says how much of the matching logs an export wrote.
type ExportResult struct {
	Count int
	// Truncated means more logs matched than ExportMaxRows.
	Truncated bool
}

// Export hands the newest ExportMaxRows matching logs to write, a batch at a time, newest first.
// A cancelled ctx returns ctx.Err(); running past ExportDeadline is a gateway timeout.
func (s *Query) Export(ctx context.Context, actor *auth.Identity, in *ReadInput, write func(logs []*models.Log) error) (*ExportResult, error) {
	deadlineCtx, cancel := context.WithTimeout(ctx, ExportDeadline)
	defer cancel()
	result, err := s.export(deadlineCtx, actor, in, write)
	if err != nil && ctx.Err() == nil && (deadlineCtx.Err() != nil || errors.Is(err, context.DeadlineExceeded)) {
		return nil, errutil.GatewayTimeout("%s", ExportTimeoutMessage).WithErrf("auditlog.Export: %w", err)
	}
	return result, err
}

func (s *Query) export(ctx context.Context, actor *auth.Identity, in *ReadInput, write func(logs []*models.Log) error) (*ExportResult, error) {
	result := &ExportResult{}
	filter, err := s.prepare(ctx, actor, in, exportPlanRefusal)
	if err != nil || filter == nil {
		return result, err
	}

	var cursor *models.Cursor
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		// The last batch reads one past the cap, which tells a file cut at the cap from one that holds every match.
		remaining := ExportMaxRows - result.Count
		isFinalBatch := remaining <= exportBatchSize
		limit := exportBatchSize
		if isFinalBatch {
			limit = remaining + 1
		}
		logs, err := s.deps.Logs.FindOlder(ctx, filter, cursor, limit)
		if err != nil {
			return nil, err
		}
		if len(logs) == 0 {
			return result, nil
		}
		cursor = models.CursorOf(logs[len(logs)-1])

		rows := logs
		if isFinalBatch && len(logs) > remaining {
			result.Truncated = true
			rows = logs[:remaining]
		}
		if err := write(rows); err != nil {
			return nil, err
		}
		result.Count += len(rows)
		if result.Truncated || len(logs) < limit {
			return result, nil
		}
	}
}
