// Package keystoretest holds the behavior every keystore.KeyStore implementation must share.
package keystoretest

import (
	"context"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/keystore"
)

// RunContract runs against a store that starts empty. Keys are prefixed per test, so one store can
// serve the whole run.
func RunContract(t *testing.T, store keystore.KeyStore) {
	ctx := context.Background()
	const hour = time.Hour
	key := func(t *testing.T, name string) string { return t.Name() + ":" + name }

	t.Run("GetItem_MissingKey", func(t *testing.T) {
		value, found, err := store.LookupItem(ctx, key(t, "k"))
		require.NoError(t, err)
		assert.False(t, found)
		assert.Empty(t, value)

		plain, err := store.GetItem(ctx, key(t, "k"))
		require.NoError(t, err)
		assert.Empty(t, plain)

		raw, err := store.GetItemBytes(ctx, key(t, "k"))
		require.NoError(t, err)
		assert.Nil(t, raw)

		ttl, err := store.TTL(ctx, key(t, "k"))
		require.NoError(t, err)
		assert.Equal(t, keystore.TTLMissingKey, ttl)
	})

	t.Run("SetItem_StoresWithoutExpiry", func(t *testing.T) {
		k := key(t, "k")
		require.NoError(t, store.SetItem(ctx, k, "v"))
		value, found, err := store.GetItemPrimary(ctx, k)
		require.NoError(t, err)
		assert.True(t, found)
		assert.Equal(t, "v", value)
		ttl, err := store.TTL(ctx, k)
		require.NoError(t, err)
		assert.Equal(t, keystore.TTLNoExpiry, ttl)

		changed, err := store.SetExpiry(ctx, k, hour)
		require.NoError(t, err)
		assert.True(t, changed)
		ttl, _ = store.TTL(ctx, k)
		assert.InDelta(t, 3600, ttl, 2)

		changed, err = store.SetExpiry(ctx, key(t, "absent"), hour)
		require.NoError(t, err)
		assert.False(t, changed)
	})

	t.Run("SetItemWithExpiryNX_RefusesWhileKeyExists", func(t *testing.T) {
		k := key(t, "k")
		set, err := store.SetItemWithExpiryNX(ctx, k, hour, "first")
		require.NoError(t, err)
		assert.True(t, set)
		set, err = store.SetItemWithExpiryNX(ctx, k, hour, "second")
		require.NoError(t, err)
		assert.False(t, set)
		value, _ := store.GetItem(ctx, k)
		assert.Equal(t, "first", value)
	})

	t.Run("GetItems_KeepsKeyOrderWithNilForMissing", func(t *testing.T) {
		a, b, missing := key(t, "a"), key(t, "b"), key(t, "missing")
		require.NoError(t, store.SetItemWithExpiry(ctx, a, hour, "1"))
		require.NoError(t, store.SetItemWithExpiry(ctx, b, hour, "2"))
		for _, get := range []func(context.Context, []string) ([]*string, error){store.GetItems, store.GetItemsPrimary} {
			values, err := get(ctx, []string{b, missing, a})
			require.NoError(t, err)
			require.Len(t, values, 3)
			assert.Equal(t, "2", *values[0])
			assert.Nil(t, values[1])
			assert.Equal(t, "1", *values[2])
		}
		values, err := store.GetItems(ctx, nil)
		require.NoError(t, err)
		assert.Empty(t, values)
	})

	t.Run("DeleteItems_CountsOnlyExistingKeys", func(t *testing.T) {
		a, b := key(t, "a"), key(t, "b")
		require.NoError(t, store.SetItem(ctx, a, "1"))
		require.NoError(t, store.SetItem(ctx, b, "2"))
		n, err := store.DeleteItems(ctx, []string{a, key(t, "absent")})
		require.NoError(t, err)
		assert.EqualValues(t, 1, n)
		n, err = store.DeleteItems(ctx, nil)
		require.NoError(t, err)
		assert.EqualValues(t, 0, n)
		n, err = store.DeleteItem(ctx, b)
		require.NoError(t, err)
		assert.EqualValues(t, 1, n)
		n, _ = store.DeleteItem(ctx, b)
		assert.EqualValues(t, 0, n)
	})

	t.Run("DeleteItemIfValue_LeavesAnotherOwnersValue", func(t *testing.T) {
		k := key(t, "k")
		require.NoError(t, store.SetItem(ctx, k, "mine"))
		deleted, err := store.DeleteItemIfValue(ctx, k, "theirs")
		require.NoError(t, err)
		assert.False(t, deleted)
		value, _ := store.GetItem(ctx, k)
		assert.Equal(t, "mine", value)

		deleted, err = store.DeleteItemIfValue(ctx, k, "mine")
		require.NoError(t, err)
		assert.True(t, deleted)
		_, found, _ := store.GetItemPrimary(ctx, k)
		assert.False(t, found)
	})

	t.Run("PatternOperations_MatchOnlyThePattern", func(t *testing.T) {
		prefix := key(t, "scan")
		require.NoError(t, store.SetItem(ctx, prefix+":a", "1"))
		require.NoError(t, store.SetItem(ctx, prefix+":b", "2"))
		require.NoError(t, store.SetItem(ctx, key(t, "other"), "3"))

		keys, err := store.GetKeysByPattern(ctx, prefix+":*", 0)
		require.NoError(t, err)
		assert.ElementsMatch(t, []string{prefix + ":a", prefix + ":b"}, keys)
		keys, err = store.GetKeysByPattern(ctx, prefix+":*", 1)
		require.NoError(t, err)
		assert.Len(t, keys, 1)

		n, err := store.DeleteItemsByPattern(ctx, keystore.DeleteByPatternOptions{Pattern: prefix + ":*", Delay: time.Millisecond, Jitter: time.Nanosecond})
		require.NoError(t, err)
		assert.EqualValues(t, 2, n)
		value, _ := store.GetItem(ctx, key(t, "other"))
		assert.Equal(t, "3", value)
	})

	t.Run("IncrementBy_KeepsExistingExpiry", func(t *testing.T) {
		k := key(t, "k")
		n, err := store.IncrementBy(ctx, k, 2)
		require.NoError(t, err)
		assert.EqualValues(t, 2, n)
		ttl, _ := store.TTL(ctx, k)
		assert.Equal(t, keystore.TTLNoExpiry, ttl)

		timed := key(t, "timed")
		require.NoError(t, store.SetItemWithExpiry(ctx, timed, hour, "5"))
		n, err = store.IncrementBy(ctx, timed, 3)
		require.NoError(t, err)
		assert.EqualValues(t, 8, n)
		ttl, _ = store.TTL(ctx, timed)
		assert.InDelta(t, 3600, ttl, 2)
	})

	t.Run("IncrementByAndRefreshExpiryIfUnderLimit_RefusesPastLimit", func(t *testing.T) {
		k := key(t, "k")
		for want := int64(1); want <= 2; want++ {
			n, err := store.IncrementByAndRefreshExpiryIfUnderLimit(ctx, k, 2, hour)
			require.NoError(t, err)
			assert.Equal(t, want, n)
		}
		n, err := store.IncrementByAndRefreshExpiryIfUnderLimit(ctx, k, 2, hour)
		require.NoError(t, err)
		assert.Equal(t, keystore.Rejected, n)
		value, _ := store.GetItem(ctx, k)
		assert.Equal(t, "2", value)
		ttl, _ := store.TTL(ctx, k)
		assert.InDelta(t, 3600, ttl, 2)
	})

	t.Run("IncrementByIfUnderLimitWithFixedExpiry_KeepsFirstExpiry", func(t *testing.T) {
		k := key(t, "k")
		n, err := store.IncrementByIfUnderLimitWithFixedExpiry(ctx, k, 3, 5, time.Minute)
		require.NoError(t, err)
		assert.EqualValues(t, 3, n)
		n, err = store.IncrementByIfUnderLimitWithFixedExpiry(ctx, k, 2, 5, hour)
		require.NoError(t, err)
		assert.EqualValues(t, 5, n)
		ttl, _ := store.TTL(ctx, k)
		assert.InDelta(t, 60, ttl, 2)

		n, err = store.IncrementByIfUnderLimitWithFixedExpiry(ctx, k, 1, 5, hour)
		require.NoError(t, err)
		assert.Equal(t, keystore.Rejected, n)
		value, _ := store.GetItem(ctx, k)
		assert.Equal(t, "5", value)
	})

	t.Run("IncrementByWithFixedExpiry_AddsToRunningTotal", func(t *testing.T) {
		k := key(t, "k")
		n, err := store.IncrementByWithFixedExpiry(ctx, k, 4, time.Minute)
		require.NoError(t, err)
		assert.EqualValues(t, 4, n)
		n, err = store.IncrementByWithFixedExpiry(ctx, k, 6, hour)
		require.NoError(t, err)
		assert.EqualValues(t, 10, n)
		ttl, _ := store.TTL(ctx, k)
		assert.InDelta(t, 60, ttl, 2)
	})

	t.Run("IncrementByWithExpiry_RollsExpiryForward", func(t *testing.T) {
		k := key(t, "k")
		_, err := store.IncrementByWithExpiry(ctx, k, 4, time.Minute)
		require.NoError(t, err)
		n, err := store.IncrementByWithExpiry(ctx, k, 1, hour)
		require.NoError(t, err)
		assert.EqualValues(t, 5, n)
		ttl, _ := store.TTL(ctx, k)
		assert.InDelta(t, 3600, ttl, 2)
	})

	t.Run("IncrementSeededWithExpiry_SeedsOnlyAMissingKey", func(t *testing.T) {
		k := key(t, "k")
		n, err := store.IncrementSeededWithExpiry(ctx, k, 1000, hour)
		require.NoError(t, err)
		assert.EqualValues(t, 1001, n)
		n, err = store.IncrementSeededWithExpiry(ctx, k, 5000, hour)
		require.NoError(t, err)
		assert.EqualValues(t, 1002, n)
	})

	t.Run("DecrementByOrDelete_NeverLeavesZero", func(t *testing.T) {
		k := key(t, "k")
		_, err := store.IncrementBy(ctx, k, 2)
		require.NoError(t, err)
		n, err := store.DecrementByOrDelete(ctx, k)
		require.NoError(t, err)
		assert.EqualValues(t, 1, n)
		n, err = store.DecrementByOrDelete(ctx, k)
		require.NoError(t, err)
		assert.EqualValues(t, 0, n)
		_, found, _ := store.GetItemPrimary(ctx, k)
		assert.False(t, found)
		n, err = store.DecrementByOrDelete(ctx, k)
		require.NoError(t, err)
		assert.EqualValues(t, 0, n)
	})

	t.Run("DecrementIfExists_LeavesMissingKeyMissing", func(t *testing.T) {
		k := key(t, "k")
		_, found, err := store.DecrementIfExists(ctx, k)
		require.NoError(t, err)
		assert.False(t, found)
		_, found, _ = store.GetItemPrimary(ctx, k)
		assert.False(t, found)

		require.NoError(t, store.SetItem(ctx, k, "0"))
		n, found, err := store.DecrementIfExists(ctx, k)
		require.NoError(t, err)
		assert.True(t, found)
		assert.EqualValues(t, -1, n)
	})

	t.Run("ClaimLeastLoaded_PicksLowestTotal", func(t *testing.T) {
		a, b := key(t, "a"), key(t, "b")
		_, err := store.ClaimLeastLoaded(ctx, []string{a, b}, []int64{1}, hour)
		require.ErrorContains(t, err, "baseOccupancies must have one entry per key")

		idx, err := store.ClaimLeastLoaded(ctx, nil, nil, hour)
		require.NoError(t, err)
		assert.Equal(t, 0, idx)

		idx, err = store.ClaimLeastLoaded(ctx, []string{a, b}, []int64{1, 0}, hour)
		require.NoError(t, err)
		assert.Equal(t, 2, idx)
		// a and b now tie at 1; the tie goes to the first key.
		idx, err = store.ClaimLeastLoaded(ctx, []string{a, b}, []int64{1, 0}, hour)
		require.NoError(t, err)
		assert.Equal(t, 1, idx)
		idx, err = store.ClaimLeastLoaded(ctx, []string{a, b}, []int64{1, 0}, hour)
		require.NoError(t, err)
		assert.Equal(t, 2, idx)
		ttl, _ := store.TTL(ctx, b)
		assert.InDelta(t, 3600, ttl, 2)
	})

	t.Run("ProbeDistinctMember_NewOnlyOnce", func(t *testing.T) {
		k := key(t, "k")
		isNew, err := store.ProbeDistinctMember(ctx, k, "alice", hour)
		require.NoError(t, err)
		assert.True(t, isNew)
		isNew, err = store.ProbeDistinctMember(ctx, k, "alice", hour)
		require.NoError(t, err)
		assert.False(t, isNew)
		isNew, err = store.ProbeDistinctMember(ctx, k, "bob", hour)
		require.NoError(t, err)
		assert.True(t, isNew)
	})

	t.Run("Hash_SetAndGet", func(t *testing.T) {
		k := key(t, "k")
		added, err := store.HashSet(ctx, k, "field", "1")
		require.NoError(t, err)
		assert.EqualValues(t, 1, added)
		added, err = store.HashSet(ctx, k, "field", "2")
		require.NoError(t, err)
		assert.EqualValues(t, 0, added)
		value, found, err := store.HashGet(ctx, k, "field")
		require.NoError(t, err)
		assert.True(t, found)
		assert.Equal(t, "2", value)
		_, found, err = store.HashGet(ctx, k, "absent")
		require.NoError(t, err)
		assert.False(t, found)
	})

	t.Run("IndexedItems_IndexOnlyFlaggedMembers", func(t *testing.T) {
		index := key(t, "index")
		item := func(name string) string { return key(t, "item:"+name) }
		set := func(name string, expiry time.Duration, indexed bool) {
			require.NoError(t, store.SetIndexedItemWithExpiry(ctx, keystore.IndexedItem{
				IndexKey: index, Member: name, ItemKey: item(name), Value: "payload-" + name, Expiry: expiry, Indexed: indexed,
			}))
		}
		set("a", time.Minute, true)
		set("b", hour, true)
		set("c", hour, false)

		members, err := store.SortedSetMembersPrimary(ctx, index)
		require.NoError(t, err)
		assert.Equal(t, []string{"a", "b"}, members)
		value, _ := store.GetItem(ctx, item("c"))
		assert.Equal(t, "payload-c", value)
		ttl, _ := store.TTL(ctx, index)
		assert.InDelta(t, 3600, ttl, 2)

		set("a", time.Minute, false)
		members, _ = store.SortedSetMembersPrimary(ctx, index)
		assert.Equal(t, []string{"b"}, members)

		require.NoError(t, store.DeleteIndexedItems(ctx, index, []string{"b"}, []string{item("b"), item("a")}))
		ttl, _ = store.TTL(ctx, index)
		assert.Equal(t, keystore.TTLMissingKey, ttl)
		_, found, _ := store.GetItemPrimary(ctx, item("b"))
		assert.False(t, found)
		value, _ = store.GetItem(ctx, item("c"))
		assert.Equal(t, "payload-c", value)

		require.NoError(t, store.DeleteIndexedItems(ctx, index, nil, nil))
	})

	t.Run("SortedSetRangeByScore_InclusiveBounds", func(t *testing.T) {
		index := key(t, "index")
		for _, name := range []string{"short", "long"} {
			expiry := time.Minute
			if name == "long" {
				expiry = hour
			}
			require.NoError(t, store.SetIndexedItemWithExpiry(ctx, keystore.IndexedItem{
				IndexKey: index, Member: name, ItemKey: key(t, name), Value: "v", Expiry: expiry, Indexed: true,
			}))
		}
		all, err := store.SortedSetRangeByScore(ctx, index, "-inf", "+inf")
		require.NoError(t, err)
		assert.Equal(t, []string{"short", "long"}, all)

		soon := time.Now().Add(10 * time.Minute).UnixMilli()
		early, err := store.SortedSetRangeByScore(ctx, index, "-inf", formatInt(soon))
		require.NoError(t, err)
		assert.Equal(t, []string{"short"}, early)
		late, err := store.SortedSetRangeByScore(ctx, index, "("+formatInt(soon), "+inf")
		require.NoError(t, err)
		assert.Equal(t, []string{"long"}, late)

		none, err := store.SortedSetRangeByScore(ctx, key(t, "absent"), "-inf", "+inf")
		require.NoError(t, err)
		assert.Empty(t, none)
	})

	t.Run("SortedSetSlots_ClaimUntilLimit", func(t *testing.T) {
		k := key(t, "slots")
		claim := func(member string) bool {
			ok, err := store.ClaimSortedSetSlot(ctx, k, member, 2, hour)
			require.NoError(t, err)
			return ok
		}
		assert.True(t, claim("a"))
		assert.True(t, claim("b"))
		assert.False(t, claim("c"))
		assert.True(t, claim("a"), "a held slot renews without taking another")
		assert.False(t, claim("c"))

		require.NoError(t, store.ReleaseSortedSetSlot(ctx, k, "a"))
		assert.True(t, claim("c"))
		assert.False(t, claim("a"), "a released slot is not taken back once the others are taken")

		members, err := store.SortedSetMembersPrimary(ctx, k)
		require.NoError(t, err)
		assert.ElementsMatch(t, []string{"b", "c"}, members)
	})

	t.Run("SortedSetSlots_ConcurrentClaimsRespectLimit", func(t *testing.T) {
		k := key(t, "slots")
		const limit, claimers = 3, 20
		var mu sync.Mutex
		admitted := 0
		var wg sync.WaitGroup
		for i := range claimers {
			wg.Add(1)
			go func() {
				defer wg.Done()
				ok, err := store.ClaimSortedSetSlot(ctx, k, formatInt(int64(i)), limit, hour)
				if err == nil && ok {
					mu.Lock()
					admitted++
					mu.Unlock()
				}
			}()
		}
		wg.Wait()
		assert.Equal(t, limit, admitted)
	})

	t.Run("Streams_AddRangeTrimCollect", func(t *testing.T) {
		stream := key(t, "stream")
		var ids []string
		for i := range 5 {
			id, err := store.StreamAdd(ctx, stream, "*", map[string]string{"n": formatInt(int64(i))})
			require.NoError(t, err)
			ids = append(ids, id)
		}
		length, err := store.StreamLength(ctx, stream)
		require.NoError(t, err)
		assert.EqualValues(t, 5, length)

		firstTwo, err := store.StreamRange(ctx, stream, "-", "+", 2)
		require.NoError(t, err)
		require.Len(t, firstTwo, 2)
		assert.Equal(t, ids[0], firstTwo[0].ID)
		assert.Equal(t, map[string]string{"n": "0"}, firstTwo[0].Values)

		entries, lastID, err := store.StreamCollect(ctx, stream, 2, 3)
		require.NoError(t, err)
		assert.Len(t, entries, 4, "collection stops at the first batch boundary past maxEntries")
		assert.Equal(t, ids[3], lastID)

		entries, lastID, err = store.StreamCollect(ctx, stream, 10, 100)
		require.NoError(t, err)
		assert.Len(t, entries, 5)
		assert.Equal(t, ids[4], lastID)

		removed, err := store.StreamTrim(ctx, stream, ids[1], false)
		require.NoError(t, err)
		assert.EqualValues(t, 1, removed)
		removed, err = store.StreamTrim(ctx, stream, ids[2], true)
		require.NoError(t, err)
		assert.EqualValues(t, 2, removed)
		rest, err := store.StreamRange(ctx, stream, "-", "+", 0)
		require.NoError(t, err)
		require.Len(t, rest, 2)
		assert.Equal(t, ids[3], rest[0].ID)

		entries, lastID, err = store.StreamCollect(ctx, key(t, "absent"), 10, 100)
		require.NoError(t, err)
		assert.Empty(t, entries)
		assert.Empty(t, lastID)
	})

	t.Run("StreamAddWithOptions_ExactTrimAndExpiry", func(t *testing.T) {
		stream := key(t, "stream")
		for range 5 {
			_, err := store.StreamAddWithOptions(ctx, stream, "*", map[string]string{"k": "v"},
				keystore.StreamAddOptions{MaxLen: 2, ExactTrim: true, Expiry: hour})
			require.NoError(t, err)
		}
		length, err := store.StreamLength(ctx, stream)
		require.NoError(t, err)
		assert.EqualValues(t, 2, length)
		ttl, _ := store.TTL(ctx, stream)
		assert.InDelta(t, 3600, ttl, 2)
	})

	t.Run("AcquireLock_ExcludesSecondOwnerUntilRelease", func(t *testing.T) {
		resources := []string{key(t, "lock")}
		noRetry := &keystore.LockSettings{NoRetry: true}
		lock, err := store.AcquireLock(ctx, resources, 30*time.Second, noRetry)
		require.NoError(t, err)

		_, err = store.AcquireLock(ctx, resources, 30*time.Second, noRetry)
		require.Error(t, err)
		assert.True(t, keystore.IsLockHeldByAnotherOwner(err))

		require.NoError(t, lock.Release(ctx))
		again, err := store.AcquireLock(ctx, resources, 30*time.Second, noRetry)
		require.NoError(t, err)
		require.NoError(t, again.Release(ctx))
	})

	t.Run("WaitTillReady_ReturnsOnceValueIsReady", func(t *testing.T) {
		k := key(t, "k")
		waits := 0
		err := store.WaitTillReady(ctx, keystore.WaitTillReadyOptions{
			Key:     k,
			IsReady: func(value string, found bool) bool { return found && value == "done" },
			OnWait: func() {
				waits++
				require.NoError(t, store.SetItem(ctx, k, "done"))
			},
			Delay:  5 * time.Millisecond,
			Jitter: time.Nanosecond,
		})
		require.NoError(t, err)
		assert.Equal(t, 1, waits)

		waits = 0
		err = store.WaitTillReady(ctx, keystore.WaitTillReadyOptions{
			Key:           key(t, "never"),
			IsReady:       func(string, bool) bool { return false },
			OnWait:        func() { waits++ },
			WaitIteration: 2,
			Delay:         time.Millisecond,
			Jitter:        time.Nanosecond,
		})
		require.NoError(t, err, "giving up is not an error, as in the TypeScript key store")
		assert.Equal(t, 3, waits)
	})
}

func formatInt(n int64) string {
	return strconv.FormatInt(n, 10)
}
