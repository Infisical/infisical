//go:build integration

package keystore_test

import (
	"context"
	"io"
	"log/slog"
	"os"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/wait"

	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/keystore/keystoretest"
	"github.com/infisical/api/internal/platform/pg/pgtest"
)

// newRedis uses TEST_REDIS_URL when set, else starts a throwaway Redis container.
func newRedis(t *testing.T) redis.UniversalClient {
	t.Helper()
	ctx := context.Background()
	url := os.Getenv("TEST_REDIS_URL")
	if url == "" {
		container, err := testcontainers.GenericContainer(ctx, testcontainers.GenericContainerRequest{
			ContainerRequest: testcontainers.ContainerRequest{
				Image:        "redis:7-alpine",
				ExposedPorts: []string{"6379/tcp"},
				WaitingFor:   wait.ForLog("Ready to accept connections"),
			},
			Started: true,
		})
		require.NoError(t, err)
		t.Cleanup(func() { _ = container.Terminate(context.Background()) })
		endpoint, err := container.Endpoint(ctx, "")
		require.NoError(t, err)
		url = "redis://" + endpoint
	}
	opts, err := redis.ParseURL(url)
	require.NoError(t, err)
	client := redis.NewClient(opts)
	t.Cleanup(func() { _ = client.Close() })
	require.NoError(t, client.FlushDB(ctx).Err())
	return client
}

func TestRedisKeyStore_Contract(t *testing.T) {
	keystoretest.RunContract(t, keystore.NewKeyStore(newRedis(t)))
}

func TestRedisKeyStore_SlotSetExpiresAfterSlotExpiry(t *testing.T) {
	ctx := context.Background()
	store := keystore.NewKeyStore(newRedis(t))
	ok, err := store.ClaimSortedSetSlot(ctx, "slots", "a", 1, time.Second)
	require.NoError(t, err)
	assert.True(t, ok)
	ok, _ = store.ClaimSortedSetSlot(ctx, "slots", "b", 1, time.Second)
	assert.False(t, ok)

	time.Sleep(1200 * time.Millisecond)
	ttl, err := store.TTL(ctx, "slots")
	require.NoError(t, err)
	assert.Equal(t, keystore.TTLMissingKey, ttl)
	ok, _ = store.ClaimSortedSetSlot(ctx, "slots", "b", 1, time.Second)
	assert.True(t, ok)
}

func TestRedlock_ExtendAndRetryUntilReleased(t *testing.T) {
	ctx := context.Background()
	redlock := keystore.NewRedlock(newRedis(t), keystore.LockSettings{RetryCount: 20, RetryDelay: 20 * time.Millisecond, RetryJitter: time.Millisecond})
	lock, err := redlock.Acquire(ctx, []string{"a", "b"}, 5*time.Second, nil)
	require.NoError(t, err)
	lock, err = lock.Extend(ctx, 5*time.Second)
	require.NoError(t, err)

	_, err = redlock.Acquire(ctx, []string{"b"}, time.Second, &keystore.LockSettings{NoRetry: true})
	require.Error(t, err)
	assert.True(t, keystore.IsLockHeldByAnotherOwner(err))
	assert.EqualError(t, err, "The operation was unable to achieve a quorum during its retry window.")

	go func() {
		time.Sleep(60 * time.Millisecond)
		_ = lock.Release(ctx)
	}()
	waited, err := redlock.Acquire(ctx, []string{"b"}, time.Second, nil)
	require.NoError(t, err)
	require.NoError(t, waited.Release(ctx))
}

func TestPgKeyValueStore_CountersAndPrune(t *testing.T) {
	ctx := context.Background()
	db := pgtest.New(t)
	store := keystore.NewPgKeyValueStore(db, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ks := keystore.NewKeyStoreWithOptions(newRedis(t), keystore.Options{PgCounters: store})

	n, err := ks.PgIncrementBy(ctx, "counter", keystore.PgIncrementOptions{Incr: 5})
	require.NoError(t, err)
	assert.EqualValues(t, 1, n, "the first write stores 1 whatever the increment")
	n, err = ks.PgIncrementBy(ctx, "counter", keystore.PgIncrementOptions{Incr: 5})
	require.NoError(t, err)
	assert.EqualValues(t, 6, n)
	n, err = ks.PgGetIntItem(ctx, "counter")
	require.NoError(t, err)
	assert.EqualValues(t, 6, n)
	n, err = ks.PgGetIntItem(ctx, "absent")
	require.NoError(t, err)
	assert.EqualValues(t, 0, n)

	tx, err := db.Primary().Begin(ctx)
	require.NoError(t, err)
	_, err = ks.PgIncrementBy(ctx, "counter", keystore.PgIncrementOptions{Tx: tx})
	require.NoError(t, err)
	require.NoError(t, tx.Rollback(ctx))
	n, _ = ks.PgGetIntItem(ctx, "counter")
	assert.EqualValues(t, 6, n, "a rolled-back increment leaves the counter unchanged")

	past := time.Now().Add(-time.Minute)
	_, err = store.IncrementBy(ctx, "expired", 1, &past, nil)
	require.NoError(t, err)
	n, _ = ks.PgGetIntItem(ctx, "expired")
	assert.EqualValues(t, 0, n)

	store.PruneExpiredKeys(ctx)
	var rows int
	require.NoError(t, db.Primary().QueryRow(ctx, `SELECT count(*) FROM key_value_store`).Scan(&rows))
	assert.Equal(t, 1, rows, "only the expired row is pruned")
}
