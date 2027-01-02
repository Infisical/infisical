package redlock_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/redlock"
)

func newRedlock(t *testing.T, settings redlock.Settings) (*redlock.Redlock, *miniredis.Miniredis) {
	t.Helper()
	server := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: server.Addr()})
	t.Cleanup(func() { _ = client.Close() })
	return redlock.New(client, settings), server
}

func fastSettings() redlock.Settings {
	settings := redlock.DefaultSettings()
	settings.RetryCount = 2
	settings.RetryDelay = 5 * time.Millisecond
	settings.RetryJitter = 0
	return settings
}

func TestAcquire_LocksEveryResourceAndReleaseRemovesThem(t *testing.T) {
	locker, server := newRedlock(t, fastSettings())
	ctx := context.Background()

	lock, err := locker.Acquire(ctx, []string{"{r}a", "{r}b"}, time.Second)
	require.NoError(t, err)
	require.True(t, server.Exists("{r}a"))
	require.True(t, server.Exists("{r}b"))
	require.True(t, lock.Expiration().After(time.Now()))

	require.NoError(t, lock.Release(ctx))
	require.False(t, server.Exists("{r}a"))
	require.False(t, server.Exists("{r}b"))
}

func TestAcquire_FailsWhenAnyResourceIsHeldAndLeavesStateUnchanged(t *testing.T) {
	locker, server := newRedlock(t, fastSettings())
	ctx := context.Background()

	_, err := locker.Acquire(ctx, []string{"b"}, time.Second)
	require.NoError(t, err)
	held, _ := server.Get("b")

	_, err = locker.Acquire(ctx, []string{"a", "b"}, time.Second)
	require.Error(t, err)
	require.True(t, redlock.IsLockHeldByAnotherOwner(err))
	var execErr *redlock.ExecutionError
	require.ErrorAs(t, err, &execErr)
	require.Equal(t, 3, execErr.Attempts)

	require.False(t, server.Exists("a"))
	stillHeld, _ := server.Get("b")
	require.Equal(t, held, stillHeld)
}

func TestAcquire_RejectsSubMillisecondDuration(t *testing.T) {
	locker, _ := newRedlock(t, fastSettings())
	_, err := locker.Acquire(context.Background(), []string{"a"}, 1500*time.Microsecond)
	require.Error(t, err)
}

func TestExtend_FailsAfterAnotherOwnerTookTheLock(t *testing.T) {
	locker, server := newRedlock(t, fastSettings())
	ctx := context.Background()

	lock, err := locker.Acquire(ctx, []string{"a"}, time.Second)
	require.NoError(t, err)
	require.NoError(t, lock.Extend(ctx, 2*time.Second))

	require.NoError(t, server.Set("a", "someone-else"))
	require.Error(t, lock.Extend(ctx, time.Second))

	require.NoError(t, lock.Release(ctx))
	value, _ := server.Get("a")
	require.Equal(t, "someone-else", value, "release must not delete another owner's lock")
}

func TestUsing_HoldsExtendsAndReleases(t *testing.T) {
	locker, server := newRedlock(t, fastSettings())
	settings := fastSettings()
	settings.AutomaticExtensionThreshold = 100 * time.Millisecond

	err := locker.UsingWith(context.Background(), []string{"a"}, 250*time.Millisecond, settings, func(ctx context.Context) error {
		time.Sleep(400 * time.Millisecond)
		require.NoError(t, ctx.Err())
		require.True(t, server.Exists("a"))
		return nil
	})
	require.NoError(t, err)
	require.False(t, server.Exists("a"))
}

func TestUsing_ReturnsRoutineErrorAndReleases(t *testing.T) {
	locker, server := newRedlock(t, fastSettings())
	boom := errors.New("boom")
	err := locker.Using(context.Background(), []string{"a"}, time.Second, func(context.Context) error { return boom })
	require.ErrorIs(t, err, boom)
	require.False(t, server.Exists("a"))
}

func TestUsing_RejectsDurationTooCloseToExtensionThreshold(t *testing.T) {
	locker, server := newRedlock(t, fastSettings())
	called := false
	err := locker.Using(context.Background(), []string{"a"}, 550*time.Millisecond, func(context.Context) error {
		called = true
		return nil
	})
	require.Error(t, err)
	require.False(t, called)
	require.False(t, server.Exists("a"))
}
