package service_test

import (
	"context"
	"log/slog"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/serveradmin/service"
	"github.com/infisical/api/internal/platform/keystore"
)

type recordingQueue struct{ jobs []service.InvalidateCacheJob }

func (q *recordingQueue) EnqueueInvalidateCache(_ context.Context, job service.InvalidateCacheJob) error {
	q.jobs = append(q.jobs, job)
	return nil
}

func TestCacheInvalidation(t *testing.T) {
	ctx := context.Background()
	store := keystore.NewMemoryKeyStore()
	q := &recordingQueue{}
	svc := service.NewCacheInvalidation(ctx, slog.New(slog.DiscardHandler), &service.CacheDeps{KeyStore: store, Queue: q})

	require.NoError(t, svc.Invalidate(ctx, service.CacheSecrets))
	require.Len(t, q.jobs, 1)
	require.Equal(t, service.CacheSecrets, q.jobs[0].Data.Type)

	invalidating, err := svc.IsInvalidating(ctx)
	require.NoError(t, err)
	require.False(t, invalidating)

	require.NoError(t, store.SetItem(ctx, keystore.SecretManagerCachePrefix+":project:secrets", "cached"))
	require.NoError(t, store.SetItem(ctx, "other:key", "kept"))
	require.NoError(t, svc.HandleInvalidate(ctx, q.jobs[0]))

	cached, err := store.GetItem(ctx, keystore.SecretManagerCachePrefix+":project:secrets")
	require.NoError(t, err)
	require.Empty(t, cached)
	kept, err := store.GetItem(ctx, "other:key")
	require.NoError(t, err)
	require.Equal(t, "kept", kept)
	invalidating, err = svc.IsInvalidating(ctx)
	require.NoError(t, err)
	require.False(t, invalidating)
}
