package keystore

import (
	"context"
	"errors"
	"math/rand/v2"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/infisical/api/internal/platform/pg"
)

// Redis TTL replies for keys that have no remaining lifetime to report.
const (
	TTLMissingKey int64 = -2
	TTLNoExpiry   int64 = -1
)

// Rejected is what the limit-guarded counters return when adding would exceed the limit.
const Rejected int64 = -1

const defaultStreamMaxLen int64 = 1_000_000

// KeyStore is the Redis-backed key-value store, plus the Postgres counters used where a value must
// survive a Redis flush. Writes and the "Primary" reads go to the primary; other reads may be served by
// a read replica and can lag a write made just before.
type KeyStore interface {
	SetItem(ctx context.Context, key string, value string) error
	// GetItem returns "" for a missing key. Use LookupItem when an empty value is meaningful.
	GetItem(ctx context.Context, key string) (string, error)
	LookupItem(ctx context.Context, key string) (value string, found bool, err error)
	GetItemPrimary(ctx context.Context, key string) (value string, found bool, err error)
	// GetItemBytes reads a value written as raw bytes; nil when the key is missing.
	GetItemBytes(ctx context.Context, key string) ([]byte, error)
	// GetItems returns one entry per key, nil where the key is missing.
	GetItems(ctx context.Context, keys []string) ([]*string, error)
	GetItemsPrimary(ctx context.Context, keys []string) ([]*string, error)
	SetExpiry(ctx context.Context, key string, expiry time.Duration) (bool, error)
	// TTL returns the remaining lifetime in seconds, TTLNoExpiry or TTLMissingKey.
	TTL(ctx context.Context, key string) (int64, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
	SetItemWithExpiryNX(ctx context.Context, key string, expiry time.Duration, value string) (bool, error)
	DeleteItem(ctx context.Context, key string) (int64, error)
	// DeleteItemIfValue deletes the key only while it still holds value, so a lock holder cannot
	// release a lock that expired and was taken by someone else.
	DeleteItemIfValue(ctx context.Context, key string, value string) (bool, error)
	DeleteItems(ctx context.Context, keys []string) (int64, error)
	DeleteItemsByPattern(ctx context.Context, opts DeleteByPatternOptions) (int64, error)
	GetKeysByPattern(ctx context.Context, pattern string, limit int) ([]string, error)

	IncrementBy(ctx context.Context, key string, value int64) (int64, error)
	// IncrementByAndRefreshExpiryIfUnderLimit adds 1 and refreshes the expiry, or returns Rejected
	// without touching the expiry when the count would exceed limit.
	IncrementByAndRefreshExpiryIfUnderLimit(ctx context.Context, key string, limit int64, expiry time.Duration) (int64, error)
	// IncrementByIfUnderLimitWithFixedExpiry adds value only if the total stays within limit, else
	// returns Rejected. The expiry is set only when the key has none, so it counts from the first write.
	IncrementByIfUnderLimitWithFixedExpiry(ctx context.Context, key string, value, limit int64, expiry time.Duration) (int64, error)
	IncrementByWithFixedExpiry(ctx context.Context, key string, value int64, expiry time.Duration) (int64, error)
	// IncrementByWithExpiry adds value and resets the expiry on every call.
	IncrementByWithExpiry(ctx context.Context, key string, value int64, expiry time.Duration) (int64, error)
	// IncrementSeededWithExpiry adds 1; a key that did not exist is also rebased by seed, so a
	// resurrected counter restarts above any value it held before.
	IncrementSeededWithExpiry(ctx context.Context, key string, seed int64, expiry time.Duration) (int64, error)
	// DecrementByOrDelete subtracts 1, deleting the key instead of leaving it at or below zero.
	DecrementByOrDelete(ctx context.Context, key string) (int64, error)
	// DecrementIfExists subtracts 1; found is false, and the key stays absent, when it did not exist.
	DecrementIfExists(ctx context.Context, key string) (value int64, found bool, err error)
	// ClaimLeastLoaded increments the key whose base occupancy plus reserved count is lowest and
	// returns its 1-based index, or 0 when no keys were given. Ties go to the earliest key.
	ClaimLeastLoaded(ctx context.Context, keys []string, baseOccupancies []int64, expiry time.Duration) (int, error)
	// ProbeDistinctMember records member in a HyperLogLog and reports whether it was new to the key.
	ProbeDistinctMember(ctx context.Context, key string, member string, expiry time.Duration) (bool, error)

	HashSet(ctx context.Context, key, field, value string) (int64, error)
	HashGet(ctx context.Context, key, field string) (value string, found bool, err error)

	SetIndexedItemWithExpiry(ctx context.Context, item IndexedItem) error
	DeleteIndexedItems(ctx context.Context, indexKey string, members []string, itemKeys []string) error
	// SortedSetRangeByScore takes Redis score bounds such as "-inf", "(5" or "1700000000000".
	SortedSetRangeByScore(ctx context.Context, key string, min, max string) ([]string, error)
	SortedSetMembersPrimary(ctx context.Context, key string) ([]string, error)
	// ClaimSortedSetSlot takes one of limit slots for member until expiry; a member that already
	// holds a slot renews it.
	ClaimSortedSetSlot(ctx context.Context, key, member string, limit int64, expiry time.Duration) (bool, error)
	ReleaseSortedSetSlot(ctx context.Context, key, member string) error

	// StreamAdd appends to a stream capped at roughly one million entries. Pass "*" as id to
	// auto-generate the entry ID.
	StreamAdd(ctx context.Context, stream string, id string, values map[string]string) (string, error)
	StreamAddWithOptions(ctx context.Context, stream string, id string, values map[string]string, opts StreamAddOptions) (string, error)
	StreamRange(ctx context.Context, stream, start, end string, count int64) ([]StreamEntry, error)
	// StreamTrim drops entries older than minID, and minID itself when inclusive.
	StreamTrim(ctx context.Context, stream, minID string, inclusive bool) (int64, error)
	StreamLength(ctx context.Context, stream string) (int64, error)
	// StreamCollect reads up to maxEntries from the start of the stream in batches of batchSize.
	// lastID is "" when the stream is empty.
	StreamCollect(ctx context.Context, stream string, batchSize, maxEntries int64) (entries []StreamEntry, lastID string, err error)

	EvalScript(ctx context.Context, script string, keys []string, args ...any) (any, error)

	PgIncrementBy(ctx context.Context, key string, opts PgIncrementOptions) (int64, error)
	// PgGetIntItem returns 0 for a missing or expired key.
	PgGetIntItem(ctx context.Context, key string) (int64, error)

	AcquireLock(ctx context.Context, resources []string, duration time.Duration, settings *LockSettings) (*Lock, error)
	WaitTillReady(ctx context.Context, opts WaitTillReadyOptions) error
}

type DeleteByPatternOptions struct {
	Pattern string
	// BatchSize defaults to 500, Delay to 1500ms and Jitter to 200ms when zero.
	BatchSize int
	Delay     time.Duration
	Jitter    time.Duration
}

// IndexedItem is a payload stored under ItemKey whose Member is listed in the sorted set IndexKey,
// scored by expiry time, while Indexed is true.
type IndexedItem struct {
	IndexKey string
	Member   string
	ItemKey  string
	Value    string
	Expiry   time.Duration
	Indexed  bool
}

type StreamAddOptions struct {
	// MaxLen defaults to one million entries when zero.
	MaxLen int64
	// Expiry, when set, is applied to the whole stream in the same transaction as the append.
	Expiry time.Duration
	// ExactTrim trims to exactly MaxLen. Approximate trimming only drops whole blocks of about 100
	// entries, so small caps need it.
	ExactTrim bool
}

// StreamEntry is one stream record.
type StreamEntry struct {
	ID     string
	Values map[string]string
}

type PgIncrementOptions struct {
	// Incr defaults to 1 when zero.
	Incr int64
	// Tx runs the write inside the caller's transaction when set.
	Tx pg.Querier
	// Expiry, when set, moves the row's expiry to now plus Expiry.
	Expiry time.Duration
}

type WaitTillReadyOptions struct {
	Key string
	// IsReady receives the current value; found is false when the key is missing.
	IsReady func(value string, found bool) bool
	OnWait  func()
	// WaitIteration defaults to 10, Delay to 1s and Jitter to 200ms when zero.
	WaitIteration int
	Delay         time.Duration
	Jitter        time.Duration
}

// PgCounters is the Postgres key-value table behind PgIncrementBy and PgGetIntItem.
type PgCounters interface {
	IncrementBy(ctx context.Context, key string, incr int64, expiresAt *time.Time, tx pg.Querier) (int64, error)
	FindOneInt(ctx context.Context, key string, tx pg.Querier) (int64, error)
}

type Options struct {
	ReadReplicas []redis.UniversalClient
	PgCounters   PgCounters
}

type redisKeyStore struct {
	client     redis.UniversalClient
	replicas   []redis.UniversalClient
	pgCounters PgCounters
	redlock    *Redlock
}

// NewKeyStore builds a key store with no read replicas. Its Postgres counters return an error.
func NewKeyStore(client redis.UniversalClient) KeyStore {
	return NewKeyStoreWithOptions(client, Options{})
}

func NewKeyStoreWithOptions(client redis.UniversalClient, opts Options) KeyStore {
	return &redisKeyStore{
		client:     client,
		replicas:   opts.ReadReplicas,
		pgCounters: opts.PgCounters,
		redlock:    NewRedlock(client, LockSettings{RetryCount: 2, RetryDelay: 200 * time.Millisecond}),
	}
}

func (k *redisKeyStore) reader() redis.UniversalClient {
	if len(k.replicas) == 0 {
		return k.client
	}
	return k.replicas[rand.IntN(len(k.replicas))]
}

func seconds(d time.Duration) int64 {
	return int64(d / time.Second)
}

func applyJitter(delay, jitter time.Duration) time.Duration {
	if jitter > 0 {
		delay += time.Duration(rand.Int64N(int64(2*jitter))) - jitter
	}
	return max(0, delay)
}

func sleep(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func lookup(cmd *redis.StringCmd) (string, bool, error) {
	val, err := cmd.Result()
	if errors.Is(err, redis.Nil) {
		return "", false, nil
	}
	return val, err == nil, err
}

func mget(ctx context.Context, client redis.UniversalClient, keys []string) ([]*string, error) {
	if len(keys) == 0 {
		return []*string{}, nil
	}
	vals, err := client.MGet(ctx, keys...).Result()
	if err != nil {
		return nil, err
	}
	out := make([]*string, len(vals))
	for i, v := range vals {
		if s, ok := v.(string); ok {
			out[i] = &s
		}
	}
	return out, nil
}

func (k *redisKeyStore) SetItem(ctx context.Context, key, value string) error {
	return k.client.Set(ctx, key, value, 0).Err()
}

func (k *redisKeyStore) GetItem(ctx context.Context, key string) (string, error) {
	val, _, err := k.LookupItem(ctx, key)
	return val, err
}

func (k *redisKeyStore) LookupItem(ctx context.Context, key string) (string, bool, error) {
	return lookup(k.reader().Get(ctx, key))
}

func (k *redisKeyStore) GetItemPrimary(ctx context.Context, key string) (string, bool, error) {
	return lookup(k.client.Get(ctx, key))
}

func (k *redisKeyStore) GetItemBytes(ctx context.Context, key string) ([]byte, error) {
	val, err := k.reader().Get(ctx, key).Bytes()
	if errors.Is(err, redis.Nil) {
		return nil, nil
	}
	return val, err
}

func (k *redisKeyStore) GetItems(ctx context.Context, keys []string) ([]*string, error) {
	return mget(ctx, k.reader(), keys)
}

func (k *redisKeyStore) GetItemsPrimary(ctx context.Context, keys []string) ([]*string, error) {
	return mget(ctx, k.client, keys)
}

func (k *redisKeyStore) SetExpiry(ctx context.Context, key string, expiry time.Duration) (bool, error) {
	return k.client.Expire(ctx, key, expiry).Result()
}

func (k *redisKeyStore) TTL(ctx context.Context, key string) (int64, error) {
	ttl, err := k.client.TTL(ctx, key).Result()
	if err != nil {
		return 0, err
	}
	// go-redis reports the -1 and -2 replies as raw nanosecond durations.
	if ttl < 0 {
		return int64(ttl), nil
	}
	return seconds(ttl), nil
}

func (k *redisKeyStore) SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error {
	return k.client.Set(ctx, key, value, expiry).Err()
}

func (k *redisKeyStore) SetItemWithExpiryNX(ctx context.Context, key string, expiry time.Duration, value string) (bool, error) {
	return k.client.SetNX(ctx, key, value, expiry).Result()
}

func (k *redisKeyStore) DeleteItem(ctx context.Context, key string) (int64, error) {
	return k.client.Del(ctx, key).Result()
}

func (k *redisKeyStore) DeleteItemIfValue(ctx context.Context, key, value string) (bool, error) {
	n, err := k.client.Eval(ctx, deleteIfValueScript, []string{key}, value).Int64()
	return n == 1, err
}

func (k *redisKeyStore) DeleteItems(ctx context.Context, keys []string) (int64, error) {
	if len(keys) == 0 {
		return 0, nil
	}
	return k.client.Del(ctx, keys...).Result()
}

func (k *redisKeyStore) DeleteItemsByPattern(ctx context.Context, opts DeleteByPatternOptions) (int64, error) {
	batchSize := opts.BatchSize
	if batchSize <= 0 {
		batchSize = 500
	}
	delay, jitter := opts.Delay, opts.Jitter
	if delay == 0 {
		delay = 1500 * time.Millisecond
	}
	if jitter == 0 {
		jitter = 200 * time.Millisecond
	}

	var cursor uint64
	var totalDeleted int64
	for {
		keys, next, err := k.client.Scan(ctx, cursor, opts.Pattern, 1000).Result()
		if err != nil {
			return totalDeleted, err
		}
		cursor = next

		for i := 0; i < len(keys); i += batchSize {
			batch := keys[i:min(i+batchSize, len(keys))]
			pipe := k.client.Pipeline()
			for _, key := range batch {
				pipe.Unlink(ctx, key)
			}
			// Per-key failures are left for the next sweep, as a pipeline does not abort on them.
			_, _ = pipe.Exec(ctx)
			totalDeleted += int64(len(batch))

			// Pause between batches so a large purge does not starve other Redis clients.
			if err := sleep(ctx, applyJitter(delay, jitter)); err != nil {
				return totalDeleted, err
			}
		}
		if cursor == 0 {
			return totalDeleted, nil
		}
	}
}

func (k *redisKeyStore) GetKeysByPattern(ctx context.Context, pattern string, limit int) ([]string, error) {
	var cursor uint64
	allKeys := []string{}
	for {
		keys, next, err := k.reader().Scan(ctx, cursor, pattern, 1000).Result()
		if err != nil {
			return nil, err
		}
		cursor = next
		allKeys = append(allKeys, keys...)
		if limit > 0 && len(allKeys) >= limit {
			return allKeys[:limit], nil
		}
		if cursor == 0 {
			return allKeys, nil
		}
	}
}

func (k *redisKeyStore) IncrementBy(ctx context.Context, key string, value int64) (int64, error) {
	return k.client.IncrBy(ctx, key, value).Result()
}

func (k *redisKeyStore) IncrementByAndRefreshExpiryIfUnderLimit(ctx context.Context, key string, limit int64, expiry time.Duration) (int64, error) {
	return k.client.Eval(ctx, incrementAndRefreshExpiryIfUnderLimitScript, []string{key}, limit, seconds(expiry)).Int64()
}

func (k *redisKeyStore) IncrementByIfUnderLimitWithFixedExpiry(ctx context.Context, key string, value, limit int64, expiry time.Duration) (int64, error) {
	return k.client.Eval(ctx, incrementByIfUnderLimitWithFixedExpiryScript, []string{key}, value, limit, seconds(expiry)).Int64()
}

func (k *redisKeyStore) IncrementByWithFixedExpiry(ctx context.Context, key string, value int64, expiry time.Duration) (int64, error) {
	return k.client.Eval(ctx, incrementByWithFixedExpiryScript, []string{key}, value, seconds(expiry)).Int64()
}

func (k *redisKeyStore) IncrementByWithExpiry(ctx context.Context, key string, value int64, expiry time.Duration) (int64, error) {
	return k.client.Eval(ctx, incrementWithExpiryScript, []string{key}, value, seconds(expiry)).Int64()
}

func (k *redisKeyStore) IncrementSeededWithExpiry(ctx context.Context, key string, seed int64, expiry time.Duration) (int64, error) {
	return k.client.Eval(ctx, incrementSeededWithExpiryScript, []string{key}, seed, seconds(expiry)).Int64()
}

func (k *redisKeyStore) DecrementByOrDelete(ctx context.Context, key string) (int64, error) {
	return k.client.Eval(ctx, decrementOrDeleteScript, []string{key}).Int64()
}

func (k *redisKeyStore) DecrementIfExists(ctx context.Context, key string) (int64, bool, error) {
	n, err := k.client.Eval(ctx, decrementIfExistsScript, []string{key}).Int64()
	if errors.Is(err, redis.Nil) {
		return 0, false, nil
	}
	return n, err == nil, err
}

func (k *redisKeyStore) ClaimLeastLoaded(ctx context.Context, keys []string, baseOccupancies []int64, expiry time.Duration) (int, error) {
	if len(keys) == 0 {
		return 0, nil
	}
	if len(keys) != len(baseOccupancies) {
		return 0, errors.New("claimLeastLoaded: baseOccupancies must have one entry per key")
	}
	args := make([]any, 0, len(baseOccupancies)+1)
	for _, n := range baseOccupancies {
		args = append(args, strconv.FormatInt(n, 10))
	}
	args = append(args, seconds(expiry))
	return k.client.Eval(ctx, claimLeastLoadedScript, keys, args...).Int()
}

func (k *redisKeyStore) ProbeDistinctMember(ctx context.Context, key, member string, expiry time.Duration) (bool, error) {
	n, err := k.client.Eval(ctx, probeDistinctMemberScript, []string{key}, member, seconds(expiry)).Int64()
	return n == 1, err
}

func (k *redisKeyStore) HashSet(ctx context.Context, key, field, value string) (int64, error) {
	return k.client.HSet(ctx, key, field, value).Result()
}

func (k *redisKeyStore) HashGet(ctx context.Context, key, field string) (string, bool, error) {
	return lookup(k.client.HGet(ctx, key, field))
}

func (k *redisKeyStore) SetIndexedItemWithExpiry(ctx context.Context, item IndexedItem) error {
	now := time.Now().UnixMilli()
	indexed := "0"
	if item.Indexed {
		indexed = "1"
	}
	return k.client.Eval(ctx, indexedItemUpsertScript, []string{item.IndexKey, item.ItemKey},
		item.Member, item.Value, seconds(item.Expiry), now+seconds(item.Expiry)*1000, indexed, now).Err()
}

func (k *redisKeyStore) DeleteIndexedItems(ctx context.Context, indexKey string, members, itemKeys []string) error {
	if len(members) == 0 && len(itemKeys) == 0 {
		return nil
	}
	keys := append([]string{indexKey}, itemKeys...)
	args := make([]any, len(members))
	for i, m := range members {
		args[i] = m
	}
	return k.client.Eval(ctx, deleteIndexedItemsScript, keys, args...).Err()
}

func (k *redisKeyStore) SortedSetRangeByScore(ctx context.Context, key, min, max string) ([]string, error) {
	return k.reader().ZRangeByScore(ctx, key, &redis.ZRangeBy{Min: min, Max: max}).Result()
}

func (k *redisKeyStore) SortedSetMembersPrimary(ctx context.Context, key string) ([]string, error) {
	return k.client.ZRange(ctx, key, 0, -1).Result()
}

func (k *redisKeyStore) ClaimSortedSetSlot(ctx context.Context, key, member string, limit int64, expiry time.Duration) (bool, error) {
	now := time.Now().UnixMilli()
	n, err := k.client.Eval(ctx, claimSortedSetSlotScript, []string{key},
		now, limit, now+seconds(expiry)*1000, member, seconds(expiry)).Int64()
	return n == 1, err
}

func (k *redisKeyStore) ReleaseSortedSetSlot(ctx context.Context, key, member string) error {
	return k.client.ZRem(ctx, key, member).Err()
}

func (k *redisKeyStore) StreamAdd(ctx context.Context, stream, id string, values map[string]string) (string, error) {
	return k.StreamAddWithOptions(ctx, stream, id, values, StreamAddOptions{})
}

func (k *redisKeyStore) StreamAddWithOptions(ctx context.Context, stream, id string, values map[string]string, opts StreamAddOptions) (string, error) {
	maxLen := opts.MaxLen
	if maxLen == 0 {
		maxLen = defaultStreamMaxLen
	}
	args := &redis.XAddArgs{Stream: stream, ID: id, Values: values, MaxLen: maxLen, Approx: !opts.ExactTrim}
	if opts.Expiry <= 0 {
		return k.client.XAdd(ctx, args).Result()
	}

	var add *redis.StringCmd
	_, err := k.client.TxPipelined(ctx, func(pipe redis.Pipeliner) error {
		add = pipe.XAdd(ctx, args)
		pipe.Expire(ctx, stream, opts.Expiry)
		return nil
	})
	if err != nil {
		return "", err
	}
	return add.Result()
}

func toStreamEntries(msgs []redis.XMessage) []StreamEntry {
	entries := make([]StreamEntry, len(msgs))
	for i, msg := range msgs {
		values := make(map[string]string, len(msg.Values))
		for field, value := range msg.Values {
			values[field], _ = value.(string)
		}
		entries[i] = StreamEntry{ID: msg.ID, Values: values}
	}
	return entries
}

func (k *redisKeyStore) StreamRange(ctx context.Context, stream, start, end string, count int64) ([]StreamEntry, error) {
	var msgs []redis.XMessage
	var err error
	if count > 0 {
		msgs, err = k.client.XRangeN(ctx, stream, start, end, count).Result()
	} else {
		msgs, err = k.client.XRange(ctx, stream, start, end).Result()
	}
	if err != nil {
		return nil, err
	}
	return toStreamEntries(msgs), nil
}

// trimMinID turns an inclusive bound into the exclusive MINID Redis expects.
func trimMinID(minID string, inclusive bool) string {
	if !inclusive {
		return minID
	}
	ts, seq, _ := strings.Cut(minID, "-")
	n, _ := strconv.ParseInt(seq, 10, 64)
	return ts + "-" + strconv.FormatInt(n+1, 10)
}

func (k *redisKeyStore) StreamTrim(ctx context.Context, stream, minID string, inclusive bool) (int64, error) {
	return k.client.XTrimMinID(ctx, stream, trimMinID(minID, inclusive)).Result()
}

func (k *redisKeyStore) StreamLength(ctx context.Context, stream string) (int64, error) {
	return k.client.XLen(ctx, stream).Result()
}

func (k *redisKeyStore) StreamCollect(ctx context.Context, stream string, batchSize, maxEntries int64) ([]StreamEntry, string, error) {
	return collectStream(ctx, k, stream, batchSize, maxEntries)
}

type streamRanger interface {
	StreamRange(ctx context.Context, stream, start, end string, count int64) ([]StreamEntry, error)
}

func collectStream(ctx context.Context, r streamRanger, stream string, batchSize, maxEntries int64) ([]StreamEntry, string, error) {
	entries := []StreamEntry{}
	lastID := ""
	if batchSize <= 0 {
		return entries, lastID, nil
	}
	for int64(len(entries)) < maxEntries {
		start := "-"
		if lastID != "" {
			start = "(" + lastID
		}
		batch, err := r.StreamRange(ctx, stream, start, "+", batchSize)
		if err != nil {
			return nil, "", err
		}
		if len(batch) == 0 {
			break
		}
		entries = append(entries, batch...)
		lastID = batch[len(batch)-1].ID
		if int64(len(batch)) < batchSize {
			break
		}
	}
	return entries, lastID, nil
}

func (k *redisKeyStore) EvalScript(ctx context.Context, script string, keys []string, args ...any) (any, error) {
	res, err := k.client.Eval(ctx, script, keys, args...).Result()
	if errors.Is(err, redis.Nil) {
		return nil, nil
	}
	return res, err
}

var errNoPgCounters = errors.New("keystore: Postgres counters are not configured")

func (k *redisKeyStore) PgIncrementBy(ctx context.Context, key string, opts PgIncrementOptions) (int64, error) {
	if k.pgCounters == nil {
		return 0, errNoPgCounters
	}
	return pgIncrementBy(ctx, k.pgCounters, key, opts)
}

func pgIncrementBy(ctx context.Context, counters PgCounters, key string, opts PgIncrementOptions) (int64, error) {
	incr := opts.Incr
	if incr == 0 {
		incr = 1
	}
	var expiresAt *time.Time
	if opts.Expiry > 0 {
		t := time.Now().Add(opts.Expiry)
		expiresAt = &t
	}
	return counters.IncrementBy(ctx, key, incr, expiresAt, opts.Tx)
}

func (k *redisKeyStore) PgGetIntItem(ctx context.Context, key string) (int64, error) {
	if k.pgCounters == nil {
		return 0, errNoPgCounters
	}
	return k.pgCounters.FindOneInt(ctx, key, nil)
}

func (k *redisKeyStore) AcquireLock(ctx context.Context, resources []string, duration time.Duration, settings *LockSettings) (*Lock, error) {
	return k.redlock.Acquire(ctx, resources, duration, settings)
}

func (k *redisKeyStore) WaitTillReady(ctx context.Context, opts WaitTillReadyOptions) error {
	return waitTillReady(ctx, k, opts)
}

type itemLooker interface {
	LookupItem(ctx context.Context, key string) (string, bool, error)
}

func waitTillReady(ctx context.Context, store itemLooker, opts WaitTillReadyOptions) error {
	waitIteration, delay, jitter := opts.WaitIteration, opts.Delay, opts.Jitter
	if waitIteration == 0 {
		waitIteration = 10
	}
	if delay == 0 {
		delay = time.Second
	}
	if jitter == 0 {
		jitter = 200 * time.Millisecond
	}

	for attempts := 0; ; attempts++ {
		value, found, err := store.LookupItem(ctx, opts.Key)
		if err != nil {
			return err
		}
		if opts.IsReady(value, found) || attempts > waitIteration {
			return nil
		}
		if opts.OnWait != nil {
			opts.OnWait()
		}
		if err := sleep(ctx, applyJitter(delay, jitter)); err != nil {
			return err
		}
	}
}
