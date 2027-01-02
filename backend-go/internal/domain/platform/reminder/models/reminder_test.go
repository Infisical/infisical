package models

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestDueDates(t *testing.T) {
	now := time.Date(2026, 7, 20, 13, 25, 0, 0, time.UTC)
	from, to := DueWindow(now)
	require.Equal(t, "2026-07-13T00:00:00Z", from.Format(time.RFC3339Nano))
	require.Equal(t, "2026-07-20T23:59:59.999Z", to.Format(time.RFC3339Nano))
	for _, test := range []struct {
		due  string
		days int
		want string
	}{
		{"2026-07-20T00:00:00Z", 1, "2026-07-21T00:00:00Z"},
		{"2026-07-20T10:00:00Z", 3, "2026-07-23T10:00:00Z"},
		{"2026-07-13T10:00:00Z", 2, "2026-07-21T10:00:00Z"},
		{"2026-07-14T10:00:00Z", 3, "2026-07-23T10:00:00Z"},
	} {
		due, err := time.Parse(time.RFC3339, test.due)
		require.NoError(t, err)
		require.Equal(t, test.want, AdvanceDate(due, test.days, now).Format(time.RFC3339))
	}
	local, err := time.Parse(time.RFC3339, "2026-07-20T23:00:00-04:00")
	require.NoError(t, err)
	require.Equal(t, "2026-07-21", local.UTC().Format(DateLayout))
}
func TestNewSchedule(t *testing.T) {
	now := time.Date(2026, 7, 20, 13, 25, 0, 0, time.UTC)
	_, err := NewSchedule(ScheduleInput{}, now)
	require.Error(t, err)
	repeat := 2
	r, err := NewSchedule(ScheduleInput{RepeatDays: &repeat}, now)
	require.NoError(t, err)
	require.True(t, r.IsOccurrence(now.AddDate(0, 0, repeat)))
	explicit := now.AddDate(0, 0, 4)
	r, err = NewSchedule(ScheduleInput{RepeatDays: &repeat, FromDate: &explicit, NextDate: &now}, now)
	require.NoError(t, err)
	require.True(t, r.IsOccurrence(explicit))
	r, err = NewSchedule(ScheduleInput{NextDate: &explicit}, now)
	require.NoError(t, err)
	_, recurring := r.NextOccurrence(now)
	require.False(t, recurring)
}
