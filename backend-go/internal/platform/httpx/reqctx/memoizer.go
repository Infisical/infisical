// Package reqctx holds request-scoped state shared by middleware and services:
// the memoizer of backend/src/lib/request-context and the client details the
// IP middleware resolves.
package reqctx

import (
	"context"
	"fmt"
	"sync"
)

// Memoizer caches read-only lookups for the lifetime of one request. Concurrent
// calls for the same key share one fetch; a failed fetch caches nothing.
type Memoizer struct {
	mu      sync.Mutex
	entries map[string]*memoEntry
}

type memoEntry struct {
	done  chan struct{}
	value any
	err   error
}

func NewMemoizer() *Memoizer { return &Memoizer{entries: map[string]*memoEntry{}} }

func (m *Memoizer) getOrSet(key string, fetch func() (any, error)) (any, error) {
	m.mu.Lock()
	if entry, ok := m.entries[key]; ok {
		m.mu.Unlock()
		<-entry.done
		return entry.value, entry.err
	}
	entry := &memoEntry{done: make(chan struct{})}
	m.entries[key] = entry
	m.mu.Unlock()

	entry.value, entry.err = fetch()
	if entry.err != nil {
		m.mu.Lock()
		delete(m.entries, key)
		m.mu.Unlock()
	}
	close(entry.done)
	return entry.value, entry.err
}

type memoizerKey struct{}

// WithMemoizer attaches a fresh Memoizer to ctx.
func WithMemoizer(ctx context.Context) context.Context {
	return context.WithValue(ctx, memoizerKey{}, NewMemoizer())
}

// Memoize runs fetch once per key within the request ctx belongs to. Outside a
// request (queue workers, cron jobs) it calls fetch directly.
//
// Do not use it inside a database transaction or for data the same request
// mutates and reads back.
func Memoize[T any](ctx context.Context, key string, fetch func(ctx context.Context) (T, error)) (T, error) {
	memoizer, ok := ctx.Value(memoizerKey{}).(*Memoizer)
	if !ok {
		return fetch(ctx)
	}
	value, err := memoizer.getOrSet(key, func() (any, error) { return fetch(ctx) })
	if err != nil {
		var zero T
		return zero, err
	}
	typed, ok := value.(T)
	if !ok {
		return typed, fmt.Errorf("request memo %q holds a %T, not the type this caller asked for", key, value)
	}
	return typed, nil
}
