package keystore_test

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/keystore/keystoretest"
)

func TestMemoryKeyStore_Contract(t *testing.T) {
	keystoretest.RunContract(t, keystore.NewMemoryKeyStore())
}

type fakeClock struct{ at time.Time }

func (c *fakeClock) now() time.Time          { return c.at }
func (c *fakeClock) advance(d time.Duration) { c.at = c.at.Add(d) }

func newClockedStore() (*keystore.MemoryKeyStore, *fakeClock) {
	clock := &fakeClock{at: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	return keystore.NewMemoryKeyStoreWithClock(clock.now), clock
}

func TestMemoryKeyStore_ValueExpiresAtItsTTL(t *testing.T) {
	ctx := context.Background()
	store, clock := newClockedStore()
	require.NoError(t, store.SetItemWithExpiry(ctx, "k", 10*time.Second, "v"))

	clock.advance(9 * time.Second)
	value, _ := store.GetItem(ctx, "k")
	assert.Equal(t, "v", value)
	ttl, _ := store.TTL(ctx, "k")
	assert.EqualValues(t, 1, ttl)

	clock.advance(time.Second)
	_, found, _ := store.LookupItem(ctx, "k")
	assert.False(t, found)
	set, _ := store.SetItemWithExpiryNX(ctx, "k", 10*time.Second, "again")
	assert.True(t, set)
}

func TestMemoryKeyStore_DistinctMembersForgottenAfterExpiry(t *testing.T) {
	ctx := context.Background()
	store, clock := newClockedStore()
	isNew, _ := store.ProbeDistinctMember(ctx, "k", "alice", 10*time.Second)
	assert.True(t, isNew)
	clock.advance(11 * time.Second)
	isNew, _ = store.ProbeDistinctMember(ctx, "k", "alice", 10*time.Second)
	assert.True(t, isNew)
}

func TestMemoryKeyStore_IndexPrunesMembersPastTheirDeadline(t *testing.T) {
	ctx := context.Background()
	store, clock := newClockedStore()
	set := func(member string, expiry time.Duration) {
		require.NoError(t, store.SetIndexedItemWithExpiry(ctx, keystore.IndexedItem{
			IndexKey: "index", Member: member, ItemKey: "item:" + member, Value: "v", Expiry: expiry, Indexed: true,
		}))
	}
	set("short", 10*time.Second)
	set("long", 100*time.Second)

	clock.advance(20 * time.Second)
	set("other", 5*time.Second)
	members, _ := store.SortedSetMembersPrimary(ctx, "index")
	assert.Equal(t, []string{"other", "long"}, members)
	ttl, _ := store.TTL(ctx, "index")
	assert.EqualValues(t, 80, ttl, "a shorter write never pulls the index expiry in")
}

func TestMemoryKeyStore_SlotFreedWhenHolderStopsRenewing(t *testing.T) {
	ctx := context.Background()
	store, clock := newClockedStore()
	ok, _ := store.ClaimSortedSetSlot(ctx, "slots", "a", 1, 10*time.Second)
	assert.True(t, ok)
	ok, _ = store.ClaimSortedSetSlot(ctx, "slots", "b", 1, 10*time.Second)
	assert.False(t, ok)

	clock.advance(11 * time.Second)
	ok, _ = store.ClaimSortedSetSlot(ctx, "slots", "b", 1, 10*time.Second)
	assert.True(t, ok)
}

func TestMemoryKeyStore_PgCounterStartsAtOneAndExpires(t *testing.T) {
	ctx := context.Background()
	store, clock := newClockedStore()
	n, err := store.PgIncrementBy(ctx, "k", keystore.PgIncrementOptions{Incr: 5, Expiry: time.Minute})
	require.NoError(t, err)
	assert.EqualValues(t, 1, n, "the first write stores 1 whatever the increment, as the Postgres store does")
	n, _ = store.PgIncrementBy(ctx, "k", keystore.PgIncrementOptions{Incr: 5})
	assert.EqualValues(t, 6, n)

	clock.advance(2 * time.Minute)
	n, _ = store.PgGetIntItem(ctx, "k")
	assert.EqualValues(t, 0, n)
}
