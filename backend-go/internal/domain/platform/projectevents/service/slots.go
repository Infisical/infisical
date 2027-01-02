package service

import (
	"context"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// The script is the one the TypeScript keystore runs, so both backends count
// the same connections while they run side by side.
var claimSlotScript = redis.NewScript(`
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", ARGV[1])
if not redis.call("ZSCORE", KEYS[1], ARGV[4]) and redis.call("ZCARD", KEYS[1]) >= tonumber(ARGV[2]) then
  return 0
end
redis.call("ZADD", KEYS[1], ARGV[3], ARGV[4])
redis.call("EXPIRE", KEYS[1], ARGV[5])
return 1
`)

// RedisSlots keeps slots in a sorted set scored by expiry time.
// TODO(port): data-infra — move behind the keystore once it has claimSortedSetSlot.
type RedisSlots struct {
	client redis.UniversalClient
}

func NewRedisSlots(client redis.UniversalClient) *RedisSlots {
	return &RedisSlots{client: client}
}

func (r *RedisSlots) Claim(ctx context.Context, key, member string, limit int, ttl time.Duration) (bool, error) {
	now := time.Now().UnixMilli()
	claimed, err := claimSlotScript.Run(ctx, r.client, []string{key},
		now, limit, now+ttl.Milliseconds(), member, int64(ttl/time.Second)).Int()
	if err != nil {
		return false, err
	}
	return claimed == 1, nil
}

func (r *RedisSlots) Release(ctx context.Context, key, member string) error {
	return r.client.ZRem(ctx, key, member).Err()
}

// MemorySlots is the in-memory Slots for tests.
type MemorySlots struct {
	mu   sync.Mutex
	sets map[string]map[string]time.Time
}

func NewMemorySlots() *MemorySlots {
	return &MemorySlots{sets: make(map[string]map[string]time.Time)}
}

func (m *MemorySlots) Claim(_ context.Context, key, member string, limit int, ttl time.Duration) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	set := m.sets[key]
	if set == nil {
		set = make(map[string]time.Time)
		m.sets[key] = set
	}
	for other, expires := range set {
		if !expires.After(now) {
			delete(set, other)
		}
	}
	if _, held := set[member]; !held && len(set) >= limit {
		return false, nil
	}
	set[member] = now.Add(ttl)
	return true, nil
}

func (m *MemorySlots) Release(_ context.Context, key, member string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.sets[key], member)
	return nil
}

// Members lists who holds a slot, expired or not.
func (m *MemorySlots) Members(key string) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	members := make([]string, 0, len(m.sets[key]))
	for member := range m.sets[key] {
		members = append(members, member)
	}
	return members
}
