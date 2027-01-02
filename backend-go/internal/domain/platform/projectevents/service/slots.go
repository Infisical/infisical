package service

import (
	"context"
	"sync"
	"time"
)

// SlotStore is the part of the keystore that counts slots in a sorted set scored by expiry time.
type SlotStore interface {
	ClaimSortedSetSlot(ctx context.Context, key, member string, limit int64, expiry time.Duration) (bool, error)
	ReleaseSortedSetSlot(ctx context.Context, key, member string) error
}

// KeyStoreSlots keeps slots in the shared keystore.
type KeyStoreSlots struct{ store SlotStore }

func NewKeyStoreSlots(store SlotStore) *KeyStoreSlots { return &KeyStoreSlots{store: store} }

func (k *KeyStoreSlots) Claim(ctx context.Context, key, member string, limit int, ttl time.Duration) (bool, error) {
	return k.store.ClaimSortedSetSlot(ctx, key, member, int64(limit), ttl)
}

func (k *KeyStoreSlots) Release(ctx context.Context, key, member string) error {
	return k.store.ReleaseSortedSetSlot(ctx, key, member)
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
