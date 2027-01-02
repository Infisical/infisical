package cache_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/cache"
	"github.com/infisical/api/internal/platform/keystore"
)

var ctx = context.Background()

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

// brokenStore fails the chosen operations, like a Redis outage.
type brokenStore struct {
	*keystore.MemoryKeyStore
	failReads, failWrites bool
}

func (b *brokenStore) LookupItem(ctx context.Context, key string) (string, bool, error) {
	if b.failReads {
		return "", false, errors.New("redis down")
	}
	return b.MemoryKeyStore.LookupItem(ctx, key)
}

func (b *brokenStore) SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error {
	if b.failWrites {
		return errors.New("redis down")
	}
	return b.MemoryKeyStore.SetItemWithExpiry(ctx, key, expiry, value)
}

type user struct {
	ID    string   `json:"id"`
	Perms []string `json:"permissions"`
}

// loader counts calls and returns value (or err).
type loader[T any] struct {
	value T
	err   error
	calls int
}

func (l *loader[T]) load(context.Context) (T, error) {
	l.calls++
	return l.value, l.err
}

func newCache() (*cache.Cache, *brokenStore) {
	store := &brokenStore{MemoryKeyStore: keystore.NewMemoryKeyStore()}
	return cache.New(store, quiet, nil), store
}

func TestGet_HitReturnsCachedValueWithoutLoading(t *testing.T) {
	c, store := newCache()
	require.NoError(t, store.SetItem(ctx, "k", `{"id":"u1","permissions":["read"]}`))
	l := &loader[user]{}
	ttlCalls := 0

	got, err := cache.Get(ctx, c, cache.Entry[user]{
		Key: "k", Load: l.load,
		TTLFor: func(user) time.Duration { ttlCalls++; return time.Minute },
	})
	require.NoError(t, err)
	assert.Equal(t, user{ID: "u1", Perms: []string{"read"}}, got)
	assert.Zero(t, l.calls)
	assert.Zero(t, ttlCalls)
}

func TestGet_MissLoadsAndCachesWithTTL(t *testing.T) {
	c, store := newCache()
	l := &loader[user]{value: user{ID: "u1"}}

	got, err := cache.Get(ctx, c, cache.Entry[user]{Key: "k", TTL: 5 * time.Minute, Load: l.load})
	require.NoError(t, err)
	assert.Equal(t, "u1", got.ID)
	raw, found, _ := store.LookupItem(ctx, "k")
	require.True(t, found)
	assert.JSONEq(t, `{"id":"u1","permissions":null}`, raw)
	ttl, _ := store.TTL(ctx, "k")
	assert.EqualValues(t, 300, ttl)
	assert.EqualValues(t, 300, cache.RemainingTTL(ctx, store, quiet, "k"))
	assert.EqualValues(t, -1, cache.RemainingTTL(ctx, store, quiet, "absent"))

	_, err = cache.Get(ctx, c, cache.Entry[user]{Key: "k", TTL: 5 * time.Minute, Load: l.load})
	require.NoError(t, err)
	assert.Equal(t, 1, l.calls, "the second read is served from cache")
}

func TestGet_TTLComputedFromLoadedValue(t *testing.T) {
	c, store := newCache()
	l := &loader[int]{value: 42}
	_, err := cache.Get(ctx, c, cache.Entry[int]{
		Key: "k", TTL: time.Hour, Load: l.load,
		TTLFor: func(v int) time.Duration { return time.Duration(v) * time.Second },
	})
	require.NoError(t, err)
	ttl, _ := store.TTL(ctx, "k")
	assert.EqualValues(t, 42, ttl)
}

func TestGet_PrimitiveSliceAndNullValues(t *testing.T) {
	c, store := newCache()
	require.NoError(t, store.SetItem(ctx, "s", `"hello"`))
	require.NoError(t, store.SetItem(ctx, "n", `7`))
	require.NoError(t, store.SetItem(ctx, "a", `[1,2,3]`))
	require.NoError(t, store.SetItem(ctx, "null", `null`))

	s, err := cache.Get(ctx, c, cache.Entry[string]{Key: "s"})
	require.NoError(t, err)
	assert.Equal(t, "hello", s)
	n, err := cache.Get(ctx, c, cache.Entry[int]{Key: "n"})
	require.NoError(t, err)
	assert.Equal(t, 7, n)
	a, err := cache.Get(ctx, c, cache.Entry[[]int]{Key: "a"})
	require.NoError(t, err)
	assert.Equal(t, []int{1, 2, 3}, a)
	// A cached null is a hit: the loader is not called (it is nil here).
	p, err := cache.Get(ctx, c, cache.Entry[*user]{Key: "null"})
	require.NoError(t, err)
	assert.Nil(t, p)

	l := &loader[*user]{}
	_, err = cache.Get(ctx, c, cache.Entry[*user]{Key: "fresh-null", TTL: time.Minute, Load: l.load})
	require.NoError(t, err)
	raw, _, _ := store.LookupItem(ctx, "fresh-null")
	assert.Equal(t, "null", raw)
}

func TestGet_KeyStoreFailuresFallBackToLoader(t *testing.T) {
	c, store := newCache()
	store.failReads, store.failWrites = true, true
	l := &loader[user]{value: user{ID: "u1"}}

	got, err := cache.Get(ctx, c, cache.Entry[user]{Key: "k", TTL: time.Minute, Load: l.load})
	require.NoError(t, err)
	assert.Equal(t, "u1", got.ID)
	assert.Equal(t, 1, l.calls)
}

func TestGet_LoaderErrorIsReturnedAndNothingCached(t *testing.T) {
	c, store := newCache()
	boom := errors.New("db down")
	l := &loader[user]{err: boom}

	_, err := cache.Get(ctx, c, cache.Entry[user]{Key: "k", TTL: time.Minute, Load: l.load})
	require.ErrorIs(t, err, boom)
	_, found, _ := store.LookupItem(ctx, "k")
	assert.False(t, found)
}

func TestGet_InvalidJSONOrFailedCheckIsAMiss(t *testing.T) {
	c, store := newCache()
	require.NoError(t, store.SetItem(ctx, "bad", `{not json`))
	require.NoError(t, store.SetItem(ctx, "stale", `{"id":""}`))
	l := &loader[user]{value: user{ID: "fresh"}}

	got, err := cache.Get(ctx, c, cache.Entry[user]{Key: "bad", TTL: time.Minute, Load: l.load})
	require.NoError(t, err)
	assert.Equal(t, "fresh", got.ID)

	checks := 0
	got, err = cache.Get(ctx, c, cache.Entry[user]{
		Key: "stale", TTL: time.Minute, Load: l.load,
		Check: func(u *user) error {
			checks++
			if u.ID == "" {
				return errors.New("missing id")
			}
			return nil
		},
	})
	require.NoError(t, err)
	assert.Equal(t, "fresh", got.ID)
	assert.Equal(t, 1, checks, "the check runs on the cached value only, not on the loaded one")
	assert.Equal(t, 2, l.calls)
}

func TestGet_CheckMayFixUpCachedValue(t *testing.T) {
	c, store := newCache()
	require.NoError(t, store.SetItem(ctx, "k", `{"id":"u1"}`))
	got, err := cache.Get(ctx, c, cache.Entry[user]{
		Key:   "k",
		Check: func(u *user) error { u.Perms = []string{}; return nil },
	})
	require.NoError(t, err)
	assert.NotNil(t, got.Perms)
}
