package reqctx

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestMemoize_FetchesOncePerKeyWithinARequest(t *testing.T) {
	ctx := WithMemoizer(context.Background())
	var calls atomic.Int32
	fetch := func(context.Context) (string, error) {
		calls.Add(1)
		return "project", nil
	}

	for range 3 {
		got, err := Memoize(ctx, ProjectFindByIDKey("p1"), fetch)
		require.NoError(t, err)
		require.Equal(t, "project", got)
	}
	require.EqualValues(t, 1, calls.Load())

	_, err := Memoize(ctx, ProjectFindByIDKey("p2"), fetch)
	require.NoError(t, err)
	require.EqualValues(t, 2, calls.Load())
}

func TestMemoize_CachesZeroValues(t *testing.T) {
	ctx := WithMemoizer(context.Background())
	calls := 0
	fetch := func(context.Context) (*string, error) {
		calls++
		return nil, nil
	}
	for range 2 {
		got, err := Memoize(ctx, "k", fetch)
		require.NoError(t, err)
		require.Nil(t, got)
	}
	require.Equal(t, 1, calls)
}

func TestMemoize_DoesNotCacheFailures(t *testing.T) {
	ctx := WithMemoizer(context.Background())
	calls := 0
	fetch := func(context.Context) (int, error) {
		calls++
		if calls == 1 {
			return 0, errors.New("db down")
		}
		return 7, nil
	}
	_, err := Memoize(ctx, "k", fetch)
	require.EqualError(t, err, "db down")
	got, err := Memoize(ctx, "k", fetch)
	require.NoError(t, err)
	require.Equal(t, 7, got)
	require.Equal(t, 2, calls)
}

func TestMemoize_ConcurrentCallersShareOneFetch(t *testing.T) {
	ctx := WithMemoizer(context.Background())
	var calls atomic.Int32
	release := make(chan struct{})
	var wg sync.WaitGroup
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got, err := Memoize(ctx, "k", func(context.Context) (int, error) {
				calls.Add(1)
				<-release
				return 1, nil
			})
			require.NoError(t, err)
			require.Equal(t, 1, got)
		}()
	}
	close(release)
	wg.Wait()
	require.EqualValues(t, 1, calls.Load())
}

func TestMemoize_WithoutRequestCallsFetchEveryTime(t *testing.T) {
	calls := 0
	for range 2 {
		_, err := Memoize(context.Background(), "k", func(context.Context) (int, error) {
			calls++
			return 1, nil
		})
		require.NoError(t, err)
	}
	require.Equal(t, 2, calls)
}

func TestMemoize_RequestsAreIsolated(t *testing.T) {
	calls := 0
	fetch := func(context.Context) (int, error) {
		calls++
		return calls, nil
	}
	first, _ := Memoize(WithMemoizer(context.Background()), "k", fetch)
	second, _ := Memoize(WithMemoizer(context.Background()), "k", fetch)
	require.Equal(t, 1, first)
	require.Equal(t, 2, second)
}
