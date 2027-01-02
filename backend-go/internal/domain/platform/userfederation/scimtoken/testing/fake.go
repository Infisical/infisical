// Package scimtokentest holds the in-memory stores and the contracts every store must pass.
package scimtokentest

import (
	"cmp"
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeTokenStore struct {
	mu     sync.Mutex
	tokens []models.TokenRecord
	// RootOf maps a sub-organization to its root, for CountInOrgTree.
	RootOf map[uuid.UUID]uuid.UUID
}

var _ store.TokenStore = (*FakeTokenStore)(nil)

func NewFakeTokenStore() *FakeTokenStore { return &FakeTokenStore{RootOf: map[uuid.UUID]uuid.UUID{}} }

func (f *FakeTokenStore) FindByID(_ context.Context, id string, _ pgtx.ReadFrom) (*models.Token, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.tokens {
		if rec.ID == id {
			return models.RestoreToken(rec), nil
		}
	}
	return nil, nil
}

func (f *FakeTokenStore) ListByOrgID(_ context.Context, orgID uuid.UUID) ([]*models.Token, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*models.Token
	for _, rec := range f.tokens {
		if rec.OrgID == orgID {
			out = append(out, models.RestoreToken(rec))
		}
	}
	return out, nil
}

func (f *FakeTokenStore) CountInOrgTree(_ context.Context, rootOrgID uuid.UUID, _ pgtx.ReadFrom) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, rec := range f.tokens {
		if rec.OrgID == rootOrgID || f.RootOf[rec.OrgID] == rootOrgID {
			count++
		}
	}
	return count, nil
}

func (f *FakeTokenStore) ListExpiring(_ context.Context, limit, offset int, _ pgtx.ReadFrom) ([]*models.Token, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	var expiring []*models.Token
	for _, rec := range f.tokens {
		token := models.RestoreToken(rec)
		expiresAt := token.ExpiresAt()
		if expiresAt != nil && expiresAt.After(now) && expiresAt.Before(now.Add(7*24*time.Hour)) &&
			rec.ExpiryNotificationSent != nil && !*rec.ExpiryNotificationSent {
			expiring = append(expiring, token)
		}
	}
	slices.SortFunc(expiring, func(a, b *models.Token) int { return cmp.Compare(a.ID(), b.ID()) })
	if offset >= len(expiring) {
		return nil, nil
	}
	return expiring[offset:min(len(expiring), offset+limit)], nil
}

func (f *FakeTokenStore) Insert(_ context.Context, token *models.Token) (*models.Token, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tokens = append(f.tokens, token.Record())
	return models.RestoreToken(token.Record()), nil
}

func (f *FakeTokenStore) MarkExpiryNotified(_ context.Context, ids []string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	notified := true
	for i := range f.tokens {
		if slices.Contains(ids, f.tokens[i].ID) {
			f.tokens[i].ExpiryNotificationSent = &notified
		}
	}
	return nil
}

func (f *FakeTokenStore) Delete(_ context.Context, id string) (*models.Token, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i, rec := range f.tokens {
		if rec.ID == id {
			f.tokens = slices.Delete(f.tokens, i, i+1)
			return models.RestoreToken(rec), nil
		}
	}
	return nil, nil
}

type FakeEventStore struct {
	mu     sync.Mutex
	events []models.Event
}

var _ store.EventStore = (*FakeEventStore)(nil)

func NewFakeEventStore() *FakeEventStore { return &FakeEventStore{} }

func (f *FakeEventStore) Insert(_ context.Context, event *models.Event) (*models.Event, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := *event
	saved.CreatedAt, saved.UpdatedAt = time.Now(), time.Now()
	f.events = append(f.events, saved)
	return &saved, nil
}

func (f *FakeEventStore) ListSince(_ context.Context, orgID uuid.UUID, since time.Time, limit, offset int, _ pgtx.ReadFrom) ([]*models.Event, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var found []*models.Event
	for _, e := range f.events {
		if e.OrgID == orgID && !e.CreatedAt.Before(since) && !e.CreatedAt.After(time.Now()) {
			found = append(found, &e)
		}
	}
	slices.SortStableFunc(found, func(a, b *models.Event) int { return b.CreatedAt.Compare(a.CreatedAt) })
	if offset >= len(found) {
		return nil, nil
	}
	return found[offset:min(len(found), offset+limit)], nil
}
