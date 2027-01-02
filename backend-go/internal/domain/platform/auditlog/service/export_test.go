package service_test

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlog/service"
	auditlogtest "github.com/infisical/api/internal/domain/platform/auditlog/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

func collect(into *[]*models.Log) func([]*models.Log) error {
	return func(logs []*models.Log) error {
		*into = append(*into, logs...)
		return nil
	}
}

func TestExport_WritesEveryMatchNewestFirstInBatches(t *testing.T) {
	actor := &auth.Identity{OrgID: uuid.New()}
	logs := auditlogtest.NewFakeStore()
	seedLogs(t, logs, actor.OrgID.String(), 2500)
	query := service.NewQuery(&service.QueryDeps{Logs: logs, Access: &fakeAccess{}, Plan: fakePlan{included: true}})

	var written []*models.Log
	batches := 0
	result, err := query.Export(context.Background(), actor, readInput(""), func(batch []*models.Log) error {
		batches++
		written = append(written, batch...)
		return nil
	})
	require.NoError(t, err)
	require.Equal(t, service.ExportResult{Count: 2500}, *result)
	require.Equal(t, 3, batches)
	seen := map[string]bool{}
	for i, log := range written {
		require.False(t, seen[log.ID], "log exported twice")
		seen[log.ID] = true
		if i > 0 {
			require.False(t, log.CreatedAt.After(written[i-1].CreatedAt))
		}
	}
}

func TestExport_StopsAtTheCapAndSaysSo(t *testing.T) {
	actor := &auth.Identity{OrgID: uuid.New()}
	logs := auditlogtest.NewFakeStore()
	seedLogs(t, logs, actor.OrgID.String(), service.ExportMaxRows+1)
	query := service.NewQuery(&service.QueryDeps{Logs: logs, Access: &fakeAccess{}, Plan: fakePlan{included: true}})

	var written []*models.Log
	result, err := query.Export(context.Background(), actor, readInput(""), collect(&written))
	require.NoError(t, err)
	require.Equal(t, service.ExportResult{Count: service.ExportMaxRows, Truncated: true}, *result)
	require.Len(t, written, service.ExportMaxRows)
}

func TestExport_ExactlyTheCapIsNotTruncated(t *testing.T) {
	actor := &auth.Identity{OrgID: uuid.New()}
	logs := auditlogtest.NewFakeStore()
	seedLogs(t, logs, actor.OrgID.String(), service.ExportMaxRows)
	query := service.NewQuery(&service.QueryDeps{Logs: logs, Access: &fakeAccess{}, Plan: fakePlan{included: true}})

	var written []*models.Log
	result, err := query.Export(context.Background(), actor, readInput(""), collect(&written))
	require.NoError(t, err)
	require.Equal(t, service.ExportResult{Count: service.ExportMaxRows}, *result)
}

func TestExport_RefusalsWriteNothing(t *testing.T) {
	actor := &auth.Identity{OrgID: uuid.New()}
	logs := auditlogtest.NewFakeStore()
	seedLogs(t, logs, actor.OrgID.String(), 3)
	var written []*models.Log

	denied := service.NewQuery(&service.QueryDeps{Logs: logs, Access: &fakeAccess{orgErr: errutil.Forbidden("no")}, Plan: fakePlan{included: true}})
	_, err := denied.Export(context.Background(), actor, readInput(""), collect(&written))
	require.Error(t, err)

	noPlan := service.NewQuery(&service.QueryDeps{Logs: logs, Access: &fakeAccess{}, Plan: fakePlan{}})
	_, err = noPlan.Export(context.Background(), actor, readInput(""), collect(&written))
	var refusal *errutil.Error
	require.ErrorAs(t, err, &refusal)
	require.Equal(t, "Failed to export audit logs due to plan restriction. Upgrade your plan to export audit logs.", refusal.Message)
	require.Empty(t, written)
}

func TestExport_CancelledCallerGetsTheContextError(t *testing.T) {
	actor := &auth.Identity{OrgID: uuid.New()}
	logs := auditlogtest.NewFakeStore()
	seedLogs(t, logs, actor.OrgID.String(), 3)
	query := service.NewQuery(&service.QueryDeps{Logs: logs, Access: &fakeAccess{}, Plan: fakePlan{included: true}})

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var written []*models.Log
	_, err := query.Export(ctx, actor, readInput(""), collect(&written))
	require.True(t, errors.Is(err, context.Canceled))
	require.Empty(t, written)
}
