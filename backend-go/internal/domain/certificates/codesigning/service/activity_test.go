package service_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
)

func (e *env) seedOperation(signerID uuid.UUID, status models.OperationStatus, at time.Time) {
	e.store.SeedOperation(models.Operation{
		ID: uuid.New(), SignerID: signerID, ProjectID: "project-1", Status: status, SigningAlgorithm: "ECDSA_SHA_256",
		DataHash: "abc", ActorType: "user", ActorID: uuid.New(), CreatedAt: at,
	})
}

func TestActivityTrendForProjectAdminIsCached(t *testing.T) {
	e := newEnv(t, models.RoleAdmin)
	rec := e.seed(models.StatusActive, true)
	e.seedOperation(rec.ID, models.OperationSuccess, now)
	e.seedOperation(rec.ID, models.OperationDenied, now)
	e.seedOperation(rec.ID, models.OperationPending, now)

	periods, err := e.svc.ActivityTrend(context.Background(), e.actor, "project-1", models.ActivityRangeSevenDays, nil)
	require.NoError(t, err)
	require.Len(t, periods, 8)
	require.Equal(t, models.ActivityCount{Success: 1, Failed: 1}, periods[7].ActivityCount)
	require.Equal(t, []string{"signing-activity-trend:project-1:7d:all"}, e.cache.Keys())

	e.seedOperation(rec.ID, models.OperationSuccess, now)
	periods, err = e.svc.ActivityTrend(context.Background(), e.actor, "project-1", models.ActivityRangeSevenDays, nil)
	require.NoError(t, err)
	require.Equal(t, 1, periods[7].Success)
}

func TestActivityForSignerMemberCountsOnlyReadableSigners(t *testing.T) {
	e := newEnv(t, models.RoleAuditor)
	member := e.seed(models.StatusActive, true)
	other := e.seed(models.StatusActive, true)
	e.perm.signerIDs = []uuid.UUID{member.ID}
	e.seedOperation(member.ID, models.OperationSuccess, now)
	e.seedOperation(other.ID, models.OperationFailed, now)

	periods, err := e.svc.ActivityTrend(context.Background(), e.actor, "project-1", models.ActivityRangeThirtyDays, nil)
	require.NoError(t, err)
	require.Equal(t, models.ActivityCount{Success: 1}, periods[len(periods)-1].ActivityCount)
	require.Empty(t, e.cache.Keys())

	activity, err := e.svc.ActivityBySigner(context.Background(), e.actor, "project-1", models.ActivityRangeThirtyDays, nil, models.ActivityOrderByTotal, true)
	require.NoError(t, err)
	require.Len(t, activity.SignerTotals, 1)
	require.Equal(t, member.ID, activity.SignerTotals[0].SignerID)
	require.Empty(t, e.cache.Keys())
}

func TestActivityRequestedSigners(t *testing.T) {
	e := newEnv(t, models.RoleOperator)
	rec := e.seed(models.StatusActive, true)
	e.perm.signerIDs = []uuid.UUID{rec.ID}

	_, err := e.svc.ActivityBySigner(context.Background(), e.actor, "project-1", models.ActivityRangeSevenDays, []uuid.UUID{rec.ID}, models.ActivityOrderByFailed, false)
	require.NoError(t, err)

	missing := uuid.New()
	_, err = e.svc.ActivityTrend(context.Background(), e.actor, "project-1", models.ActivityRangeSevenDays, []uuid.UUID{rec.ID, missing})
	requireErr(t, err, http.StatusNotFound, "Signer with ID '"+missing.String()+"' not found")

	e.perm.access = models.Access{SignerMember: true, ProjectMember: true}
	_, err = e.svc.ActivityTrend(context.Background(), e.actor, "project-1", models.ActivityRangeSevenDays, []uuid.UUID{rec.ID})
	requireErr(t, err, http.StatusForbidden, "You do not have permission to read signer '"+rec.ID.String()+"'")
	require.Empty(t, e.cache.Keys())
}
