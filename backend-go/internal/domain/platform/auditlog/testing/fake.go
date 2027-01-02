// Package auditlogtest provides the in-memory Store and the contract every Store must pass.
package auditlogtest

import (
	"context"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlog/store"
)

// FakeStore is an in-memory store.Store for service tests.
type FakeStore struct {
	mu   sync.Mutex
	logs map[string]models.Log
	// InsertErr, when set, fails InsertBatch.
	InsertErr error
	// DeleteErr, when set, fails DeleteExpired.
	DeleteErr error
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{logs: map[string]models.Log{}}
}

// Snapshot captures the stored logs and returns a function that puts them back (pgtx.NewInMemoryRunner).
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[string]models.Log, len(f.logs))
	for id := range f.logs {
		saved[id] = f.logs[id]
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.logs = saved
	}
}

// Len is how many logs are stored.
func (f *FakeStore) Len() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.logs)
}

func (f *FakeStore) Backend() models.Backend { return models.BackendPostgres }

func (f *FakeStore) InsertBatch(_ context.Context, logs []*models.Log) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.InsertErr != nil {
		return f.InsertErr
	}
	for _, log := range logs {
		if _, stored := f.logs[log.ID]; !stored {
			f.logs[log.ID] = *log
		}
	}
	return nil
}

func hasString(metadata map[string]any, key, want string) bool {
	got, ok := metadata[key].(string)
	return ok && got == want
}

func matches(log *models.Log, filter *models.Filter) bool {
	if log.OrgID != filter.OrgID || log.CreatedAt.Before(filter.StartDate) || !log.CreatedAt.Before(filter.EndDate) {
		return false
	}
	if filter.ProjectID != "" && log.ProjectID != filter.ProjectID {
		return false
	}
	if filter.UserAgentType != "" && log.UserAgentType != filter.UserAgentType {
		return false
	}
	if filter.ActorType != "" && log.Actor != filter.ActorType {
		return false
	}
	if filter.ActorMetadataKey != "" && !hasString(log.ActorMetadata, filter.ActorMetadataKey, filter.ActorMetadataValue) {
		return false
	}
	for key, value := range filter.EventMetadata {
		if !hasString(log.EventMetadata, key, value) {
			return false
		}
	}
	if filter.Secret.Environment != "" && !hasString(log.EventMetadata, "environment", filter.Secret.Environment) {
		return false
	}
	if filter.Secret.SecretPath != "" && !hasString(log.EventMetadata, "secretPath", filter.Secret.SecretPath) {
		return false
	}
	if filter.Secret.SecretKey != "" && !hasString(log.EventMetadata, "secretKey", filter.Secret.SecretKey) {
		secrets, _ := log.EventMetadata["secrets"].([]any) //nolint:errcheck // absent or another shape matches nothing
		listed := slices.ContainsFunc(secrets, func(secret any) bool {
			fields, ok := secret.(map[string]any)
			return ok && hasString(fields, "secretKey", filter.Secret.SecretKey)
		})
		if !listed {
			return false
		}
	}
	if filter.EventTypes != nil && !slices.Contains(filter.EventTypes, log.EventType) {
		return false
	}
	if filter.ExcludedEventTypes != nil && slices.Contains(filter.ExcludedEventTypes, log.EventType) {
		return false
	}
	return true
}

func (f *FakeStore) Find(_ context.Context, filter *models.Filter, page models.Page) ([]*models.Log, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	found := []*models.Log{}
	for id := range f.logs {
		log := f.logs[id]
		if matches(&log, filter) {
			found = append(found, &log)
		}
	}
	sort.Slice(found, func(i, j int) bool { return found[i].CreatedAt.After(found[j].CreatedAt) })
	start := min(page.Offset, len(found))
	return found[start:min(start+page.Limit, len(found))], nil
}

func (f *FakeStore) FindOlder(_ context.Context, filter *models.Filter, after *models.Cursor, limit int) ([]*models.Log, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	found := []*models.Log{}
	for id := range f.logs {
		log := f.logs[id]
		if matches(&log, filter) && (after == nil || after.Before(&log)) {
			found = append(found, &log)
		}
	}
	sort.Slice(found, func(i, j int) bool { return models.CursorOf(found[i]).Before(found[j]) })
	return found[:min(limit, len(found))], nil
}

func (f *FakeStore) ApproximateRowCount(context.Context) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return int64(len(f.logs)), nil
}

func (f *FakeStore) CountMatches(_ context.Context, filter *models.Filter, limit int) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for id := range f.logs {
		log := f.logs[id]
		if matches(&log, filter) {
			count++
		}
	}
	return min(count, limit), nil
}

func (f *FakeStore) DeleteExpired(_ context.Context, before time.Time, limit int) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.DeleteErr != nil {
		return 0, f.DeleteErr
	}
	deleted := 0
	for id := range f.logs {
		log := f.logs[id]
		if deleted == limit {
			break
		}
		if log.ExpiresAt.Before(before) && log.CreatedAt.Before(before) {
			delete(f.logs, id)
			deleted++
		}
	}
	return deleted, nil
}
