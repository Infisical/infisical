package service_test

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlog/service"
	auditlogtest "github.com/infisical/api/internal/domain/platform/auditlog/testing"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeAccess struct {
	orgErr, projectErr error
	calls              []string
}

func (a *fakeAccess) AssertOrgRead(context.Context, *auth.Identity) error {
	a.calls = append(a.calls, "org")
	return a.orgErr
}

func (a *fakeAccess) AssertProjectRead(_ context.Context, _ *auth.Identity, projectID string) error {
	a.calls = append(a.calls, "project:"+projectID)
	return a.projectErr
}

type fakePlan struct{ included bool }

func (p fakePlan) IncludesAuditLogs(context.Context, string) (bool, error) { return p.included, nil }

var queryStart = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

func seedLogs(t *testing.T, logs *auditlogtest.FakeStore, orgID string, n int) {
	t.Helper()
	batch := make([]*models.Log, n)
	for i := range batch {
		batch[i] = &models.Log{
			ID: uuid.NewString(), OrgID: orgID, Actor: "user", ActorMetadata: map[string]any{"userId": "u1"},
			EventType: string(auditlog.EventTypeGetSecrets), EventMetadata: map[string]any{},
			CreatedAt: queryStart.Add(time.Duration(i) * time.Second), ExpiresAt: queryStart.AddDate(1, 0, 0),
		}
	}
	require.NoError(t, logs.InsertBatch(context.Background(), batch))
}

func readInput(projectID string) *service.ReadInput {
	in := &service.ReadInput{}
	in.ProjectID, in.StartDate, in.EndDate = projectID, queryStart.Add(-time.Hour), queryStart.Add(24*time.Hour)
	return in
}

func TestList_OrgWideChecksOrgAccessAndReturnsNewestFirst(t *testing.T) {
	actor := &auth.Identity{OrgID: uuid.New()}
	logs := auditlogtest.NewFakeStore()
	seedLogs(t, logs, actor.OrgID.String(), 3)
	seedLogs(t, logs, uuid.NewString(), 2)
	access := &fakeAccess{}
	query := service.NewQuery(&service.QueryDeps{Logs: logs, Access: access, Plan: fakePlan{included: true}})

	found, err := query.List(context.Background(), actor, readInput(""), models.Page{Limit: 20})
	require.NoError(t, err)
	require.Len(t, found, 3)
	require.True(t, found[0].CreatedAt.After(found[2].CreatedAt))
	require.Equal(t, []string{"org"}, access.calls)
}

func TestList_ProjectChecksProjectAccessBeforePlan(t *testing.T) {
	actor := &auth.Identity{OrgID: uuid.New()}
	denied := errors.New("denied")
	access := &fakeAccess{projectErr: denied}
	query := service.NewQuery(&service.QueryDeps{Logs: auditlogtest.NewFakeStore(), Access: access, Plan: fakePlan{}})

	_, err := query.List(context.Background(), actor, readInput("p1"), models.Page{Limit: 20})
	require.ErrorIs(t, err, denied)
	require.Equal(t, []string{"project:p1"}, access.calls)
}

func TestList_PlanWithoutAuditLogsIsRefused(t *testing.T) {
	actor := &auth.Identity{OrgID: uuid.New()}
	query := service.NewQuery(&service.QueryDeps{Logs: auditlogtest.NewFakeStore(), Access: &fakeAccess{}, Plan: fakePlan{}})

	_, err := query.List(context.Background(), actor, readInput(""), models.Page{Limit: 20})
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Contains(t, fmt.Sprint(err), "Failed to list audit logs due to plan restriction. Upgrade your plan to view audit logs.")

	_, _, err = query.Count(context.Background(), actor, readInput(""))
	require.Contains(t, fmt.Sprint(err), "Failed to count audit logs due to plan restriction. Upgrade your plan to view audit logs.")
}

func TestList_ClassesMatchingNoRequestedTypeReturnNothing(t *testing.T) {
	actor := &auth.Identity{OrgID: uuid.New()}
	logs := auditlogtest.NewFakeStore()
	seedLogs(t, logs, actor.OrgID.String(), 2)
	query := service.NewQuery(&service.QueryDeps{Logs: logs, Access: &fakeAccess{}, Plan: fakePlan{included: true}})

	in := readInput("")
	in.EventClasses = []auditlog.EventClass{auditlog.EventClassAuthorization}
	in.EventTypes = []auditlog.EventType{auditlog.EventTypeGetSecrets}
	found, err := query.List(context.Background(), actor, in, models.Page{Limit: 20})
	require.NoError(t, err)
	require.Empty(t, found)
}

func TestList_ActorIDOnActorTypeWithoutIDIsRefused(t *testing.T) {
	actor := &auth.Identity{OrgID: uuid.New()}
	query := service.NewQuery(&service.QueryDeps{Logs: auditlogtest.NewFakeStore(), Access: &fakeAccess{}, Plan: fakePlan{included: true}})

	in := readInput("")
	in.ActorType, in.ActorID = "platform", "x"
	_, err := query.List(context.Background(), actor, in, models.Page{Limit: 20})
	require.Contains(t, fmt.Sprint(err), "Actor type 'platform' does not support filtering by actor ID")
}

func TestCount_StopsAtTheCap(t *testing.T) {
	actor := &auth.Identity{OrgID: uuid.New()}
	logs := auditlogtest.NewFakeStore()
	seedLogs(t, logs, actor.OrgID.String(), models.MatchCountCap+5)
	query := service.NewQuery(&service.QueryDeps{Logs: logs, Access: &fakeAccess{}, Plan: fakePlan{included: true}})

	count, truncated, err := query.Count(context.Background(), actor, readInput(""))
	require.NoError(t, err)
	require.Equal(t, models.MatchCountCap, count)
	require.True(t, truncated)

	in := readInput("")
	in.EndDate = queryStart.Add(3 * time.Second)
	count, truncated, err = query.Count(context.Background(), actor, in)
	require.NoError(t, err)
	require.Less(t, count, models.MatchCountCap)
	require.False(t, truncated)
}
