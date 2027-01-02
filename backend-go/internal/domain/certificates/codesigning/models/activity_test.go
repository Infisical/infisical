package models_test

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
)

func TestActivityWindowPeriods(t *testing.T) {
	now := time.Date(2026, 3, 10, 15, 0, 0, 0, time.UTC)

	week := models.NewActivityWindow(models.ActivityRangeSevenDays, now)
	require.Equal(t, time.Date(2026, 3, 3, 0, 0, 0, 0, time.UTC), week.Start)
	periods := week.Periods()
	require.Len(t, periods, 8)
	require.Equal(t, "2026-03-03", periods[0])
	require.Equal(t, "2026-03-10", periods[7])

	sixMonths := models.NewActivityWindow(models.ActivityRangeSixMonths, now)
	require.Equal(t, time.Date(2025, 9, 1, 0, 0, 0, 0, time.UTC), sixMonths.Start)
	require.Equal(t, []string{"2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02", "2026-03"}, sixMonths.Periods())
}

func TestNewSignerActivityRanksAndCharts(t *testing.T) {
	now := time.Date(2026, 3, 10, 15, 0, 0, 0, time.UTC)
	w := models.NewActivityWindow(models.ActivityRangeSevenDays, now)
	var signers []models.SignerName
	var rows []models.SignerPeriodActivity
	for i, name := range []string{"h", "g", "f", "e", "d", "c", "b", "a"} {
		s := models.SignerName{ID: uuid.New(), Name: name}
		signers = append(signers, s)
		rows = append(rows, models.SignerPeriodActivity{SignerID: s.ID, Period: "2026-03-10", ActivityCount: models.ActivityCount{Success: i, Failed: 1}})
	}

	activity := models.NewSignerActivity(w, signers, rows, false, models.ActivityOrderByTotal, true)
	require.Equal(t, "a", activity.SignerTotals[0].SignerName)
	require.Equal(t, "h", activity.SignerTotals[7].SignerName)
	last := activity.Periods[len(activity.Periods)-1]
	require.Len(t, last.SignerCounts, models.MaxActivitySigners-1)
	require.Equal(t, 1+2, last.OtherCount)
	require.Equal(t, 8, last.SignerCounts[signers[7].ID])

	activity = models.NewSignerActivity(w, signers, rows, true, models.ActivityOrderByFailed, false)
	require.Equal(t, "h", activity.SignerTotals[0].SignerName)
	require.Len(t, activity.Periods[0].SignerCounts, len(signers))
	require.Zero(t, activity.Periods[0].OtherCount)
}

func TestAssertRequestRevocable(t *testing.T) {
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	later, earlier := now.Add(time.Hour), now.Add(-time.Minute)
	cases := []struct {
		name    string
		status  string
		grants  []*time.Time
		allowed bool
	}{
		{"allows revoking a pending request", "pending", nil, true},
		{"allows an approved request whose grant is inside its window", "approved", []*time.Time{&later}, true},
		{"allows an approved request whose grant has no window", "approved", []*time.Time{nil}, true},
		{"refuses an approved request whose grant is past its window", "approved", []*time.Time{&earlier}, false},
		{"refuses an approved request with no active grant", "approved", nil, false},
		{"refuses a rejected request", "rejected", nil, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := models.AssertRequestRevocable("req-1", tc.status, tc.grants, now)
			if (err == nil) != tc.allowed {
				t.Fatalf("AssertRequestRevocable = %v, allowed %v", err, tc.allowed)
			}
		})
	}
}
