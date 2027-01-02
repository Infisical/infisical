package alertingtest

import (
	"context"
	"maps"
	"slices"
	"time"
)

func (f *FakeStore) LockAlertsPerResource(context.Context, string, string) error { return nil }

func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	alerts := maps.Clone(f.alerts)
	channels := maps.Clone(f.channels)
	memberships := make(map[string]map[string]time.Time, len(f.memberships))
	for id, items := range f.memberships {
		memberships[id] = maps.Clone(items)
	}
	history := maps.Clone(f.history)
	for id, r := range history {
		r.Deliveries = slices.Clone(r.Deliveries)
		history[id] = r
	}
	messages := maps.Clone(f.messages)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.alerts, f.channels, f.memberships, f.history, f.messages = alerts, channels, memberships, history, messages
	}
}
