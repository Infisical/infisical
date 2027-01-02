package cron

import (
	"io"
	"log/slog"
	"testing"
	"time"

	robfig "github.com/robfig/cron/v3"
	"github.com/stretchr/testify/require"
)

func mustSchedule(t *testing.T, pattern string) robfig.Schedule {
	t.Helper()
	schedule, err := robfig.ParseStandard(pattern)
	require.NoError(t, err)
	return schedule
}

func TestPrevFire_IsTheLatestFireStrictlyBeforeNow(t *testing.T) {
	now := time.Date(2026, 3, 15, 12, 0, 30, 0, time.UTC)
	cases := map[string]time.Time{
		"* * * * *":    time.Date(2026, 3, 15, 12, 0, 0, 0, time.UTC),
		"*/15 * * * *": time.Date(2026, 3, 15, 12, 0, 0, 0, time.UTC),
		"5 * * * *":    time.Date(2026, 3, 15, 11, 5, 0, 0, time.UTC),
		"0 0 * * *":    time.Date(2026, 3, 15, 0, 0, 0, 0, time.UTC),
		"0 0 * * 0":    time.Date(2026, 3, 15, 0, 0, 0, 0, time.UTC),
		"0 0 1 * *":    time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC),
		"0 0 1 1 *":    time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC),
	}
	for pattern, want := range cases {
		require.Equal(t, want, prevFire(mustSchedule(t, pattern), now), pattern)
	}

	onTheFire := time.Date(2026, 3, 15, 12, 0, 0, 0, time.UTC)
	require.Equal(t, time.Date(2026, 3, 15, 11, 59, 0, 0, time.UTC), prevFire(mustSchedule(t, "* * * * *"), onTheFire))
}

func newJitterManager(t *testing.T, maxJitter time.Duration) *Manager {
	t.Helper()
	m, err := New(slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, Options{MaxJitter: &maxJitter})
	require.NoError(t, err)
	return m
}

func TestJitterWindow_IsAFractionOfTheIntervalCapped(t *testing.T) {
	m := newJitterManager(t, 5*time.Minute)
	require.Equal(t, int64(15_000), m.jitterWindowMs(60_000))
	require.Equal(t, int64(75_000), m.jitterWindowMs(5*60_000))
	require.Equal(t, int64(5*60_000), m.jitterWindowMs(24*60*60_000), "the cap bounds long intervals")
	require.Zero(t, newJitterManager(t, 0).jitterWindowMs(60_000))
}

func TestJitterOffset_IsStablePerNameAndInsideTheWindow(t *testing.T) {
	window := int64(15_000)
	first := jitterOffsetMs("daily-resource-cleanup", window)
	require.Equal(t, first, jitterOffsetMs("daily-resource-cleanup", window))
	require.NotEqual(t, first, jitterOffsetMs("daily-reminders", window))
	for _, name := range []string{"a", "b", "health-alert", "certificate-cleanup"} {
		offset := jitterOffsetMs(name, window)
		require.GreaterOrEqual(t, offset, int64(0))
		require.Less(t, offset, window)
	}
	require.Zero(t, jitterOffsetMs("a", 0))
	// sha256("a") starts ca978112ca1b; the TS backend reads those 48 bits big-endian.
	require.Equal(t, int64(0xca978112ca1b)%window, jitterOffsetMs("a", window))
}

func TestEligibleAt_NeverReachesTheNextFireAndFirstRetryStillFits(t *testing.T) {
	m := newJitterManager(t, 5*time.Minute)
	for _, interval := range []int64{60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 24 * 60 * 60_000} {
		scheduledAt := int64(1_700_000_040_000)
		eligible := m.eligibleAtMs("health-alert", scheduledAt, scheduledAt+interval)
		require.Less(t, eligible, scheduledAt+interval)
		require.Less(t, eligible+30_000+nextFireBuffer.Milliseconds(), scheduledAt+interval)
	}
	require.Equal(t, int64(1000), newJitterManager(t, 0).eligibleAtMs("x", 1000, 61_000))
}
