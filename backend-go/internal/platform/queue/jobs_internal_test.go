package queue

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestBackoffDelayAfter_FixedAndExponential(t *testing.T) {
	fixed := Backoff{Type: BackoffFixed, Delay: 3 * time.Second}
	require.Equal(t, 3*time.Second, fixed.delayAfter(1))
	require.Equal(t, 3*time.Second, fixed.delayAfter(4))

	exponential := Backoff{Type: BackoffExponential, Delay: time.Second}
	require.Equal(t, time.Second, exponential.delayAfter(1))
	require.Equal(t, 2*time.Second, exponential.delayAfter(2))
	require.Equal(t, 8*time.Second, exponential.delayAfter(4))
}

func TestRepeatValidate_RejectsBadInput(t *testing.T) {
	require.NoError(t, Repeat{Pattern: "*/5 * * * *"}.validate())
	require.NoError(t, Repeat{Pattern: "*/10 * * * * *"}.validate())
	require.NoError(t, Repeat{Every: time.Minute}.validate())
	require.Error(t, Repeat{}.validate())
	require.Error(t, Repeat{Pattern: "not a cron"}.validate())
	require.Error(t, Repeat{Pattern: "* * * * *", Every: time.Second}.validate())
}

func TestLatestFire_CronPatternInUTC(t *testing.T) {
	repeat := Repeat{Pattern: "0 0 * * *"}
	after := time.Date(2026, 1, 1, 23, 59, 59, 0, time.UTC)

	fire, due := latestFire(repeat, after, after.Add(2*time.Second))
	require.True(t, due)
	require.Equal(t, time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC), fire)

	_, due = latestFire(repeat, after.Add(2*time.Second), after.Add(time.Hour))
	require.False(t, due)
}

func TestLatestFire_IntervalIsEpochAlignedAndSkipsMissedFires(t *testing.T) {
	repeat := Repeat{Every: 10 * time.Second}
	after := time.Unix(1_000_003, 0)

	fire, due := latestFire(repeat, after, time.Unix(1_000_035, 0))
	require.True(t, due)
	require.Equal(t, time.Unix(1_000_030, 0).UnixMilli(), fire.UnixMilli())

	_, due = latestFire(repeat, after, time.Unix(1_000_009, 0))
	require.False(t, due)
}

func TestRateLimiterReserve_AllowsMaxPerWindow(t *testing.T) {
	limiter := newRateLimiter(&RateLimit{Max: 2, Duration: time.Second})
	now := time.Unix(100, 0)
	require.Zero(t, limiter.reserve(now))
	require.Zero(t, limiter.reserve(now.Add(100*time.Millisecond)))
	require.Equal(t, 800*time.Millisecond, limiter.reserve(now.Add(200*time.Millisecond)))
	require.Zero(t, limiter.reserve(now.Add(1001*time.Millisecond)))
}
