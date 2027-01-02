package retry_test

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/retry"
)

type forbidden struct{ reset time.Time }

func (forbidden) Error() string               { return "rate limited" }
func (forbidden) StatusCode() int             { return http.StatusForbidden }
func (f forbidden) RateLimitReset() time.Time { return f.reset }

func recordingBackoff(now time.Time) (retry.Backoff, *[]time.Duration) {
	var sleeps []time.Duration
	return retry.Backoff{
		MaxRetries: 3, BaseDelay: time.Second,
		Sleep: func(_ context.Context, d time.Duration) error { sleeps = append(sleeps, d); return nil },
		Now:   func() time.Time { return now },
	}, &sleeps
}

func TestBackoffDo_ReturnsOnFirstSuccess(t *testing.T) {
	b, sleeps := recordingBackoff(time.Now())
	calls := 0
	require.NoError(t, b.Do(context.Background(), func(context.Context) error {
		calls++
		if calls < 3 {
			return errors.New("flaky")
		}
		return nil
	}))
	assert.Equal(t, 3, calls)
	assert.Equal(t, []time.Duration{time.Second, 2 * time.Second}, *sleeps)
}

func TestBackoffDo_ReturnsLastErrorWithoutSleepingAfterFinalAttempt(t *testing.T) {
	b, sleeps := recordingBackoff(time.Now())
	calls := 0
	err := b.Do(context.Background(), func(context.Context) error { calls++; return fmt.Errorf("fail %d", calls) })
	require.EqualError(t, err, "fail 4")
	assert.Equal(t, []time.Duration{time.Second, 2 * time.Second, 4 * time.Second}, *sleeps)
}

func TestBackoffDo_RateLimitWaitsForResetBoundedAndAlsoAfterLastAttempt(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	resets := []time.Time{now.Add(30 * time.Second), now.Add(10 * time.Minute), now.Add(-time.Hour), {}}
	b, sleeps := recordingBackoff(now)
	calls := 0
	err := b.Do(context.Background(), func(context.Context) error {
		calls++
		return forbidden{reset: resets[calls-1]}
	})
	require.Error(t, err)
	assert.Equal(t, []time.Duration{30 * time.Second, time.Minute, time.Second, 8 * time.Second}, *sleeps)
}

func TestBackoffDo_StopsWhenContextEnds(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	calls := 0
	err := retry.Default().Do(ctx, func(context.Context) error { calls++; return errors.New("fail") })
	require.ErrorIs(t, err, context.Canceled)
	assert.Equal(t, 1, calls)
}

func TestResetFromHeader(t *testing.T) {
	assert.Equal(t, time.Unix(1700000000, 0), retry.ResetFromHeader(http.Header{"X-Ratelimit-Reset": {"1700000000"}}))
	assert.True(t, retry.ResetFromHeader(http.Header{}).IsZero())
}

func TestIsTransientNetworkError(t *testing.T) {
	assert.True(t, retry.IsTransientNetworkError(&net.OpError{Op: "dial", Err: syscall.ECONNREFUSED}))
	assert.True(t, retry.IsTransientNetworkError(fmt.Errorf("wrapped: %w", syscall.ECONNRESET)))
	assert.True(t, retry.IsTransientNetworkError(&net.DNSError{IsNotFound: true}))
	assert.True(t, retry.IsTransientNetworkError(context.DeadlineExceeded))
	assert.False(t, retry.IsTransientNetworkError(errors.New("bad request")))
	assert.False(t, retry.IsTransientNetworkError(nil))
}
