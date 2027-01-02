package remindertest

import (
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/reminder/models"
	"github.com/infisical/api/internal/domain/platform/reminder/store"
	"github.com/stretchr/testify/require"
)

func RunStoreContract(t *testing.T, st store.Store, secretID string, scope Scope) {
	t.Helper()
	ctx := t.Context()
	got, err := st.Find(ctx, secretID)
	require.NoError(t, err)
	require.Nil(t, got)
	now := time.Date(2026, 1, 5, 5, 0, 0, 0, time.UTC)
	from, to := models.DueWindow(now)
	note := "Rotate"
	days := 2
	schedule, err := models.NewSchedule(models.ScheduleInput{Message: &note, RepeatDays: &days, FromDate: &now}, now)
	require.NoError(t, err)
	id, created, err := st.Save(ctx, secretID, schedule, false, false)
	require.NoError(t, err)
	require.True(t, created)
	got, err = st.FindForUpdate(ctx, id)
	require.NoError(t, err)
	require.Equal(t, note, *got.Record().Message)
	due, err := st.ListDue(ctx, from, to)
	require.NoError(t, err)
	require.Len(t, due, 1)
	require.Equal(t, scope.OrgID, due[0].OrgID)
	require.Equal(t, scope.ProjectID, due[0].ProjectID)
	require.Equal(t, id, due[0].Reminder.Record().ID)
	next := now.AddDate(0, 0, 3)
	schedule, err = models.NewSchedule(models.ScheduleInput{NextDate: &next}, now)
	require.NoError(t, err)
	updated, created, err := st.Save(ctx, secretID, schedule, true, false)
	require.NoError(t, err)
	require.False(t, created)
	require.Equal(t, id, updated)
	rows, err := st.List(ctx, []string{secretID})
	require.NoError(t, err)
	require.Len(t, rows, 1)
	require.Equal(t, note, *rows[0].Record().Message)
	require.Nil(t, rows[0].Record().RepeatDays)
	require.True(t, rows[0].IsOccurrence(next))
	require.NoError(t, st.Advance(ctx, id, now))
	require.NoError(t, st.DeleteBySecret(ctx, secretID))
	got, err = st.FindForUpdate(ctx, id)
	require.NoError(t, err)
	require.Nil(t, got)
}
