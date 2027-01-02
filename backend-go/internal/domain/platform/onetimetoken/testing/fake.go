// Package onetimetokentest holds the in-memory one-time token store and the contract every store passes.
package onetimetokentest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/onetimetoken/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeStore struct {
	mu     sync.Mutex
	tokens []models.Record
}

func NewFakeStore() *FakeStore { return &FakeStore{} }

// Snapshot is what pgtx.NewInMemoryRunner needs to undo a failed transaction.
func (f *FakeStore) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := slices.Clone(f.tokens)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.tokens = saved
	}
}

// All returns every stored token, for assertions.
func (f *FakeStore) All() []models.Record {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.tokens)
}

func matches(rec *models.Record, key models.Key) bool {
	orgID := ""
	if rec.OrgID != nil {
		orgID = *rec.OrgID
	}
	return rec.Type == string(key.Type) && rec.UserID != nil && *rec.UserID == key.UserID && orgID == key.OrgID
}

func copyInt(v *int) *int {
	if v == nil {
		return nil
	}
	c := *v
	return &c
}

func (f *FakeStore) Find(_ context.Context, key models.Key, _ pgtx.ReadFrom) (*models.OneTimeToken, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.tokens {
		if matches(&f.tokens[i], key) {
			rec := f.tokens[i]
			rec.TriesLeft = copyInt(rec.TriesLeft)
			return models.Restore(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
}

func (f *FakeStore) InsertMany(_ context.Context, tokens []models.NewToken) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	for i := range tokens {
		token := &tokens[i]
		userID := token.UserID
		rec := models.Record{
			ID: uuid.NewString(), Type: string(token.Type), TokenHash: token.TokenHash, TriesLeft: copyInt(token.TriesLeft),
			ExpiresAt: token.ExpiresAt, CreatedAt: now, UpdatedAt: now, UserID: &userID,
			AliasID: token.AliasID, Payload: token.Payload,
		}
		if token.OrgID != "" {
			orgID := token.OrgID
			rec.OrgID = &orgID
		}
		f.tokens = append(f.tokens, rec)
	}
	return nil
}

func (f *FakeStore) Delete(_ context.Context, key models.Key) ([]*models.OneTimeToken, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var deleted []*models.OneTimeToken
	kept := make([]models.Record, 0, len(f.tokens))
	for i := range f.tokens {
		if matches(&f.tokens[i], key) {
			deleted = append(deleted, models.Restore(f.tokens[i]))
			continue
		}
		kept = append(kept, f.tokens[i])
	}
	f.tokens = kept
	return deleted, nil
}

func (f *FakeStore) DeleteMany(_ context.Context, keys []models.Key) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tokens = slices.DeleteFunc(slices.Clone(f.tokens), func(rec models.Record) bool {
		// A key without an organization matches nothing, as a NULL never equals a tuple member in SQL.
		return slices.ContainsFunc(keys, func(key models.Key) bool { return key.OrgID != "" && matches(&rec, key) })
	})
	return nil
}

func (f *FakeStore) DecrementTries(_ context.Context, key models.Key) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.tokens {
		if matches(&f.tokens[i], key) && f.tokens[i].TriesLeft != nil {
			tries := *f.tokens[i].TriesLeft - 1
			f.tokens[i].TriesLeft = &tries
		}
	}
	return nil
}
