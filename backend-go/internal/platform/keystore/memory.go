package keystore

import (
	"context"
	"errors"
	"fmt"
	"math"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type memoryKind int

const (
	kindString memoryKind = iota
	kindSortedSet
	kindHash
	kindDistinct
	kindStream
)

type memoryItem struct {
	kind      memoryKind
	value     string
	scores    map[string]float64
	fields    map[string]string
	members   map[string]struct{}
	stream    []StreamEntry
	expiresAt time.Time
}

type pgCounter struct {
	value     int64
	expiresAt time.Time
}

// MemoryKeyStore is the in-memory KeyStore for tests. It follows Redis semantics closely enough to
// pass the same contract suite as the Redis implementation; locks and Postgres counters are held in
// the same process.
type MemoryKeyStore struct {
	mu         sync.Mutex
	now        func() time.Time
	items      map[string]*memoryItem
	pgCounters map[string]pgCounter
	locks      map[string]string
	streamSeq  int64
	lockSeq    int64
}

func NewMemoryKeyStore() *MemoryKeyStore {
	return NewMemoryKeyStoreWithClock(time.Now)
}

// NewMemoryKeyStoreWithClock lets a test move time forward to observe expiry.
func NewMemoryKeyStoreWithClock(now func() time.Time) *MemoryKeyStore {
	return &MemoryKeyStore{
		now:        now,
		items:      make(map[string]*memoryItem),
		pgCounters: make(map[string]pgCounter),
		locks:      make(map[string]string),
	}
}

// live returns the unexpired item at key, dropping an expired one. Callers hold mu.
func (m *MemoryKeyStore) live(key string) *memoryItem {
	item, ok := m.items[key]
	if !ok {
		return nil
	}
	if !item.expiresAt.IsZero() && !item.expiresAt.After(m.now()) {
		delete(m.items, key)
		return nil
	}
	return item
}

func (m *MemoryKeyStore) liveOfKind(key string, kind memoryKind) *memoryItem {
	item := m.live(key)
	if item == nil || item.kind != kind {
		return nil
	}
	return item
}

func (m *MemoryKeyStore) readInt(key string) int64 {
	item := m.liveOfKind(key, kindString)
	if item == nil {
		return 0
	}
	n, _ := strconv.ParseInt(item.value, 10, 64)
	return n
}

// writeInt stores n, keeping the key's current expiry.
func (m *MemoryKeyStore) writeInt(key string, n int64) {
	var expiresAt time.Time
	if item := m.live(key); item != nil {
		expiresAt = item.expiresAt
	}
	m.items[key] = &memoryItem{value: strconv.FormatInt(n, 10), expiresAt: expiresAt}
}

func (m *MemoryKeyStore) expire(key string, expiry time.Duration) {
	if item := m.live(key); item != nil {
		item.expiresAt = m.now().Add(expiry)
	}
}

func (m *MemoryKeyStore) SetItem(_ context.Context, key, value string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.items[key] = &memoryItem{value: value}
	return nil
}

func (m *MemoryKeyStore) GetItem(ctx context.Context, key string) (string, error) {
	value, _, err := m.LookupItem(ctx, key)
	return value, err
}

func (m *MemoryKeyStore) LookupItem(_ context.Context, key string) (string, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item := m.liveOfKind(key, kindString)
	if item == nil {
		return "", false, nil
	}
	return item.value, true, nil
}

func (m *MemoryKeyStore) GetItemPrimary(ctx context.Context, key string) (string, bool, error) {
	return m.LookupItem(ctx, key)
}

func (m *MemoryKeyStore) GetItemBytes(ctx context.Context, key string) ([]byte, error) {
	value, found, err := m.LookupItem(ctx, key)
	if !found {
		return nil, err
	}
	return []byte(value), nil
}

func (m *MemoryKeyStore) GetItems(_ context.Context, keys []string) ([]*string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]*string, len(keys))
	for i, key := range keys {
		if item := m.liveOfKind(key, kindString); item != nil {
			value := item.value
			out[i] = &value
		}
	}
	return out, nil
}

func (m *MemoryKeyStore) GetItemsPrimary(ctx context.Context, keys []string) ([]*string, error) {
	return m.GetItems(ctx, keys)
}

func (m *MemoryKeyStore) SetExpiry(_ context.Context, key string, expiry time.Duration) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.live(key) == nil {
		return false, nil
	}
	m.expire(key, expiry)
	return true, nil
}

func (m *MemoryKeyStore) TTL(_ context.Context, key string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.ttl(key), nil
}

func (m *MemoryKeyStore) ttl(key string) int64 {
	item := m.live(key)
	if item == nil {
		return TTLMissingKey
	}
	if item.expiresAt.IsZero() {
		return TTLNoExpiry
	}
	return int64(math.Ceil(item.expiresAt.Sub(m.now()).Seconds()))
}

func (m *MemoryKeyStore) SetItemWithExpiry(_ context.Context, key string, expiry time.Duration, value string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.items[key] = &memoryItem{value: value, expiresAt: m.now().Add(expiry)}
	return nil
}

func (m *MemoryKeyStore) SetItemWithExpiryNX(_ context.Context, key string, expiry time.Duration, value string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.live(key) != nil {
		return false, nil
	}
	m.items[key] = &memoryItem{value: value, expiresAt: m.now().Add(expiry)}
	return true, nil
}

func (m *MemoryKeyStore) del(key string) int64 {
	if m.live(key) == nil {
		return 0
	}
	delete(m.items, key)
	return 1
}

func (m *MemoryKeyStore) DeleteItem(_ context.Context, key string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.del(key), nil
}

func (m *MemoryKeyStore) DeleteItemIfValue(_ context.Context, key, value string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item := m.liveOfKind(key, kindString)
	if item == nil || item.value != value {
		return false, nil
	}
	delete(m.items, key)
	return true, nil
}

func (m *MemoryKeyStore) DeleteItems(_ context.Context, keys []string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var count int64
	for _, key := range keys {
		count += m.del(key)
	}
	return count, nil
}

// matchingKeys returns live keys matching a Redis glob, sorted. Callers hold mu.
func (m *MemoryKeyStore) matchingKeys(pattern string) []string {
	keys := []string{}
	for key := range m.items {
		if m.live(key) == nil {
			continue
		}
		if ok, _ := path.Match(pattern, key); ok {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	return keys
}

// DeleteItemsByPattern deletes at once; the pacing options only matter against a real Redis.
func (m *MemoryKeyStore) DeleteItemsByPattern(_ context.Context, opts DeleteByPatternOptions) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	keys := m.matchingKeys(opts.Pattern)
	for _, key := range keys {
		delete(m.items, key)
	}
	return int64(len(keys)), nil
}

func (m *MemoryKeyStore) GetKeysByPattern(_ context.Context, pattern string, limit int) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	keys := m.matchingKeys(pattern)
	if limit > 0 && len(keys) > limit {
		keys = keys[:limit]
	}
	return keys, nil
}

func (m *MemoryKeyStore) IncrementBy(_ context.Context, key string, value int64) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	next := m.readInt(key) + value
	m.writeInt(key, next)
	return next, nil
}

func (m *MemoryKeyStore) IncrementByAndRefreshExpiryIfUnderLimit(_ context.Context, key string, limit int64, expiry time.Duration) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	next := m.readInt(key) + 1
	if next > limit {
		return Rejected, nil
	}
	m.writeInt(key, next)
	m.expire(key, expiry)
	return next, nil
}

func (m *MemoryKeyStore) IncrementByIfUnderLimitWithFixedExpiry(_ context.Context, key string, value, limit int64, expiry time.Duration) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	current := m.readInt(key)
	if current+value > limit {
		return Rejected, nil
	}
	return m.incrementWithFixedExpiry(key, value, expiry), nil
}

func (m *MemoryKeyStore) IncrementByWithFixedExpiry(_ context.Context, key string, value int64, expiry time.Duration) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.incrementWithFixedExpiry(key, value, expiry), nil
}

func (m *MemoryKeyStore) incrementWithFixedExpiry(key string, value int64, expiry time.Duration) int64 {
	next := m.readInt(key) + value
	m.writeInt(key, next)
	if m.ttl(key) == TTLNoExpiry {
		m.expire(key, expiry)
	}
	return next
}

func (m *MemoryKeyStore) IncrementByWithExpiry(_ context.Context, key string, value int64, expiry time.Duration) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	next := m.readInt(key) + value
	m.writeInt(key, next)
	m.expire(key, expiry)
	return next, nil
}

func (m *MemoryKeyStore) IncrementSeededWithExpiry(_ context.Context, key string, seed int64, expiry time.Duration) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	next := m.readInt(key) + 1
	if m.live(key) == nil {
		next += seed
	}
	m.writeInt(key, next)
	m.expire(key, expiry)
	return next, nil
}

func (m *MemoryKeyStore) DecrementByOrDelete(_ context.Context, key string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	current := m.readInt(key)
	if current <= 1 {
		delete(m.items, key)
		return 0, nil
	}
	m.writeInt(key, current-1)
	return current - 1, nil
}

func (m *MemoryKeyStore) DecrementIfExists(_ context.Context, key string) (int64, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.live(key) == nil {
		return 0, false, nil
	}
	next := m.readInt(key) - 1
	m.writeInt(key, next)
	return next, true, nil
}

func (m *MemoryKeyStore) ClaimLeastLoaded(_ context.Context, keys []string, baseOccupancies []int64, expiry time.Duration) (int, error) {
	if len(keys) == 0 {
		return 0, nil
	}
	if len(keys) != len(baseOccupancies) {
		return 0, errors.New("claimLeastLoaded: baseOccupancies must have one entry per key")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	best := 0
	bestTotal := baseOccupancies[0] + m.readInt(keys[0])
	for i := 1; i < len(keys); i++ {
		if total := baseOccupancies[i] + m.readInt(keys[i]); total < bestTotal {
			best, bestTotal = i, total
		}
	}
	key := keys[best]
	next := m.readInt(key) + 1
	m.writeInt(key, next)
	// Only the first claim sets the expiry, so a busy key still elapses and leaked claims age out.
	if next == 1 {
		m.expire(key, expiry)
	}
	return best + 1, nil
}

func (m *MemoryKeyStore) ProbeDistinctMember(_ context.Context, key, member string, expiry time.Duration) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item := m.liveOfKind(key, kindDistinct)
	if item == nil {
		item = &memoryItem{kind: kindDistinct, members: make(map[string]struct{})}
		m.items[key] = item
	}
	_, seen := item.members[member]
	item.members[member] = struct{}{}
	item.expiresAt = m.now().Add(expiry)
	return !seen, nil
}

func (m *MemoryKeyStore) HashSet(_ context.Context, key, field, value string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item := m.liveOfKind(key, kindHash)
	if item == nil {
		item = &memoryItem{kind: kindHash, fields: make(map[string]string)}
		m.items[key] = item
	}
	_, existed := item.fields[field]
	item.fields[field] = value
	if existed {
		return 0, nil
	}
	return 1, nil
}

func (m *MemoryKeyStore) HashGet(_ context.Context, key, field string) (string, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item := m.liveOfKind(key, kindHash)
	if item == nil {
		return "", false, nil
	}
	value, found := item.fields[field]
	return value, found, nil
}

// sortedSet returns the sorted set at key, creating it when create is set. Callers hold mu.
func (m *MemoryKeyStore) sortedSet(key string, create bool) *memoryItem {
	item := m.liveOfKind(key, kindSortedSet)
	if item == nil && create {
		item = &memoryItem{kind: kindSortedSet, scores: make(map[string]float64)}
		m.items[key] = item
	}
	return item
}

func removeScoresUpTo(item *memoryItem, cutoff float64) {
	for member, score := range item.scores {
		if score <= cutoff {
			delete(item.scores, member)
		}
	}
}

func (m *MemoryKeyStore) SetIndexedItemWithExpiry(_ context.Context, in IndexedItem) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	expirySeconds := seconds(in.Expiry)
	wholeExpiry := time.Duration(expirySeconds) * time.Second
	m.items[in.ItemKey] = &memoryItem{value: in.Value, expiresAt: now.Add(wholeExpiry)}

	index := m.sortedSet(in.IndexKey, true)
	if in.Indexed {
		index.scores[in.Member] = float64(now.UnixMilli() + expirySeconds*1000)
	} else {
		delete(index.scores, in.Member)
	}
	removeScoresUpTo(index, float64(now.UnixMilli()))

	if len(index.scores) == 0 {
		delete(m.items, in.IndexKey)
		return nil
	}
	if current := m.ttl(in.IndexKey); current < expirySeconds {
		index.expiresAt = now.Add(wholeExpiry)
	}
	return nil
}

func (m *MemoryKeyStore) DeleteIndexedItems(_ context.Context, indexKey string, members, itemKeys []string) error {
	if len(members) == 0 && len(itemKeys) == 0 {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, itemKey := range itemKeys {
		delete(m.items, itemKey)
	}
	index := m.sortedSet(indexKey, false)
	if index == nil {
		return nil
	}
	for _, member := range members {
		delete(index.scores, member)
	}
	if len(index.scores) == 0 {
		delete(m.items, indexKey)
	}
	return nil
}

type scoreBound struct {
	value     float64
	exclusive bool
}

func parseScoreBound(raw string) (scoreBound, error) {
	bound := scoreBound{}
	if strings.HasPrefix(raw, "(") {
		bound.exclusive = true
		raw = raw[1:]
	}
	switch raw {
	case "+inf", "inf":
		bound.value = math.Inf(1)
	case "-inf":
		bound.value = math.Inf(-1)
	default:
		value, err := strconv.ParseFloat(raw, 64)
		if err != nil {
			return bound, errors.New("ERR min or max is not a float")
		}
		bound.value = value
	}
	return bound, nil
}

// orderedMembers lists members by score, then by name, as Redis orders a sorted set.
func orderedMembers(item *memoryItem) []string {
	if item == nil {
		return []string{}
	}
	members := make([]string, 0, len(item.scores))
	for member := range item.scores {
		members = append(members, member)
	}
	sort.Slice(members, func(i, j int) bool {
		si, sj := item.scores[members[i]], item.scores[members[j]]
		if si != sj {
			return si < sj
		}
		return members[i] < members[j]
	})
	return members
}

func (m *MemoryKeyStore) SortedSetRangeByScore(_ context.Context, key, min, max string) ([]string, error) {
	lower, err := parseScoreBound(min)
	if err != nil {
		return nil, err
	}
	upper, err := parseScoreBound(max)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	item := m.sortedSet(key, false)
	out := []string{}
	for _, member := range orderedMembers(item) {
		score := item.scores[member]
		aboveLower := score > lower.value || (!lower.exclusive && score == lower.value)
		belowUpper := score < upper.value || (!upper.exclusive && score == upper.value)
		if aboveLower && belowUpper {
			out = append(out, member)
		}
	}
	return out, nil
}

func (m *MemoryKeyStore) SortedSetMembersPrimary(_ context.Context, key string) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return orderedMembers(m.sortedSet(key, false)), nil
}

func (m *MemoryKeyStore) ClaimSortedSetSlot(_ context.Context, key, member string, limit int64, expiry time.Duration) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	expirySeconds := seconds(expiry)
	slots := m.sortedSet(key, true)
	removeScoresUpTo(slots, float64(now.UnixMilli()))

	_, holdsSlot := slots.scores[member]
	if !holdsSlot && int64(len(slots.scores)) >= limit {
		if len(slots.scores) == 0 {
			delete(m.items, key)
		}
		return false, nil
	}
	slots.scores[member] = float64(now.UnixMilli() + expirySeconds*1000)
	slots.expiresAt = now.Add(time.Duration(expirySeconds) * time.Second)
	return true, nil
}

func (m *MemoryKeyStore) ReleaseSortedSetSlot(_ context.Context, key, member string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	slots := m.sortedSet(key, false)
	if slots == nil {
		return nil
	}
	delete(slots.scores, member)
	if len(slots.scores) == 0 {
		delete(m.items, key)
	}
	return nil
}

func (m *MemoryKeyStore) StreamAdd(ctx context.Context, stream, id string, values map[string]string) (string, error) {
	return m.StreamAddWithOptions(ctx, stream, id, values, StreamAddOptions{})
}

// StreamAddWithOptions always trims exactly. An explicit id must be greater than the last one.
func (m *MemoryKeyStore) StreamAddWithOptions(_ context.Context, stream, id string, values map[string]string, opts StreamAddOptions) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item := m.liveOfKind(stream, kindStream)
	if item == nil {
		item = &memoryItem{kind: kindStream}
		m.items[stream] = item
	}
	if id == "*" {
		m.streamSeq++
		id = fmt.Sprintf("%d-0", m.streamSeq)
	} else if len(item.stream) > 0 && !streamIDLess(item.stream[len(item.stream)-1].ID, id) {
		return "", errors.New("ERR The ID specified in XADD is equal or smaller than the target stream top item")
	}

	copied := make(map[string]string, len(values))
	for field, value := range values {
		copied[field] = value
	}
	item.stream = append(item.stream, StreamEntry{ID: id, Values: copied})

	maxLen := opts.MaxLen
	if maxLen == 0 {
		maxLen = defaultStreamMaxLen
	}
	if excess := int64(len(item.stream)) - maxLen; excess > 0 {
		item.stream = item.stream[excess:]
	}
	if opts.Expiry > 0 {
		item.expiresAt = m.now().Add(opts.Expiry)
	}
	return id, nil
}

func parseStreamID(id string) (ms, seq int64) {
	msPart, seqPart, _ := strings.Cut(id, "-")
	ms, _ = strconv.ParseInt(msPart, 10, 64)
	seq, _ = strconv.ParseInt(seqPart, 10, 64)
	return ms, seq
}

func streamIDLess(a, b string) bool {
	aMs, aSeq := parseStreamID(a)
	bMs, bSeq := parseStreamID(b)
	if aMs != bMs {
		return aMs < bMs
	}
	return aSeq < bSeq
}

func (m *MemoryKeyStore) StreamRange(_ context.Context, stream, start, end string, count int64) ([]StreamEntry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []StreamEntry{}
	item := m.liveOfKind(stream, kindStream)
	if item == nil {
		return out, nil
	}
	startExclusive := strings.HasPrefix(start, "(")
	start = strings.TrimPrefix(start, "(")
	endExclusive := strings.HasPrefix(end, "(")
	end = strings.TrimPrefix(end, "(")

	for _, entry := range item.stream {
		if start != "-" && (streamIDLess(entry.ID, start) || (startExclusive && entry.ID == start)) {
			continue
		}
		if end != "+" && (streamIDLess(end, entry.ID) || (endExclusive && entry.ID == end)) {
			continue
		}
		out = append(out, entry)
		if count > 0 && int64(len(out)) == count {
			break
		}
	}
	return out, nil
}

func (m *MemoryKeyStore) StreamTrim(_ context.Context, stream, minID string, inclusive bool) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item := m.liveOfKind(stream, kindStream)
	if item == nil {
		return 0, nil
	}
	cut := trimMinID(minID, inclusive)
	kept := item.stream[:0:0]
	for _, entry := range item.stream {
		if !streamIDLess(entry.ID, cut) {
			kept = append(kept, entry)
		}
	}
	removed := int64(len(item.stream) - len(kept))
	item.stream = kept
	return removed, nil
}

func (m *MemoryKeyStore) StreamLength(_ context.Context, stream string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	item := m.liveOfKind(stream, kindStream)
	if item == nil {
		return 0, nil
	}
	return int64(len(item.stream)), nil
}

func (m *MemoryKeyStore) StreamCollect(ctx context.Context, stream string, batchSize, maxEntries int64) ([]StreamEntry, string, error) {
	return collectStream(ctx, m, stream, batchSize, maxEntries)
}

// EvalScript cannot run Lua; a test that needs a script runs against Redis.
func (m *MemoryKeyStore) EvalScript(context.Context, string, []string, ...any) (any, error) {
	return nil, errors.New("keystore: MemoryKeyStore does not evaluate Lua scripts")
}

// PgIncrementBy ignores opts.Tx: the counter changes even if the caller's transaction rolls back.
func (m *MemoryKeyStore) PgIncrementBy(_ context.Context, key string, opts PgIncrementOptions) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	incr := opts.Incr
	if incr == 0 {
		incr = 1
	}
	counter, exists := m.pgCounters[key]
	if exists {
		counter.value += incr
	} else {
		counter.value = 1
	}
	if opts.Expiry > 0 {
		counter.expiresAt = m.now().Add(opts.Expiry)
	}
	m.pgCounters[key] = counter
	return counter.value, nil
}

func (m *MemoryKeyStore) PgGetIntItem(_ context.Context, key string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	counter, exists := m.pgCounters[key]
	if !exists || (!counter.expiresAt.IsZero() && !counter.expiresAt.After(m.now())) {
		return 0, nil
	}
	return counter.value, nil
}

// AcquireLock fails at once when a resource is held; it does not retry and the lock never expires.
func (m *MemoryKeyStore) AcquireLock(_ context.Context, resources []string, duration time.Duration, _ *LockSettings) (*Lock, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, resource := range resources {
		if _, held := m.locks[resource]; held {
			return nil, &LockExecutionError{
				Message:  "The operation was unable to achieve a quorum during its retry window.",
				Attempts: []error{ErrResourceLocked},
			}
		}
	}
	m.lockSeq++
	value := strconv.FormatInt(m.lockSeq, 10)
	for _, resource := range resources {
		m.locks[resource] = value
	}
	return &Lock{memory: m, Resources: resources, Value: value, Expiration: m.now().Add(duration)}, nil
}

func (m *MemoryKeyStore) releaseLock(lock *Lock) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, resource := range lock.Resources {
		if m.locks[resource] == lock.Value {
			delete(m.locks, resource)
		}
	}
}

func (m *MemoryKeyStore) WaitTillReady(ctx context.Context, opts WaitTillReadyOptions) error {
	return waitTillReady(ctx, m, opts)
}
