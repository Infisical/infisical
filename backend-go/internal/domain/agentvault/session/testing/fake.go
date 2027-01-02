// Package sessiontest holds the in-memory session store and the contract both stores pass.
package sessiontest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/session/models"
	"github.com/infisical/api/internal/domain/agentvault/session/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Seed is a session as a test arranges it.
type Seed struct {
	Record    models.Record
	TokenHash string
	Metadata  []models.MetadataEntry
	// InlineSecrets is how many services or skills sent with the session still hold their secrets.
	InlineSecrets int
}

// FakeStore shows every actor by the names snapshotted on the session, as Postgres does once the
// accounts are gone.
type FakeStore struct {
	mu       sync.Mutex
	sessions map[uuid.UUID]*Seed
}

func NewFakeStore() *FakeStore { return &FakeStore{sessions: map[uuid.UUID]*Seed{}} }

func (f *FakeStore) Add(seed Seed) {
	f.mu.Lock()
	defer f.mu.Unlock()
	copied := seed
	f.sessions[seed.Record.ID] = &copied
}

// InlineSecrets reports how many of the session's inline services and skills still hold secrets.
func (f *FakeStore) InlineSecrets(id uuid.UUID) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s, ok := f.sessions[id]; ok {
		return s.InlineSecrets
	}
	return 0
}

// Snapshot returns a function restoring the store to its current state, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]Seed, len(f.sessions))
	for id, s := range f.sessions {
		saved[id] = *s
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.sessions = map[uuid.UUID]*Seed{}
		for id, s := range saved {
			copied := s
			f.sessions[id] = &copied
		}
	}
}

func (f *FakeStore) FindListing(_ context.Context, projectID string, id uuid.UUID, owner *store.Owner, _ pgtx.ReadFrom) (*models.Listing, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	s, ok := f.sessions[id]
	if !ok || s.Record.ProjectID != projectID {
		return nil, nil
	}
	if owner != nil && !ownedBy(s.Record, owner) {
		return nil, nil
	}
	return &models.Listing{
		Session:    models.RestoreSession(s.Record),
		Actor:      models.ActorOf(s.Record, models.LiveUser{}, nil),
		OnBehalfOf: models.OnBehalfOfOf(s.Record, models.LiveUser{}),
	}, nil
}

func ownedBy(r models.Record, owner *store.Owner) bool {
	switch {
	case owner.UserID != nil:
		return r.UserID != nil && *r.UserID == *owner.UserID
	case owner.IdentityID != nil:
		return r.IdentityID != nil && *r.IdentityID == *owner.IdentityID
	}
	return false
}

func (f *FakeStore) FindByID(_ context.Context, projectID string, id uuid.UUID, _ pgtx.ReadFrom) (*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s, ok := f.sessions[id]; ok && s.Record.ProjectID == projectID {
		return models.RestoreSession(s.Record), nil
	}
	return nil, nil
}

func (f *FakeStore) FindByTokenHash(_ context.Context, tokenHash string, _ pgtx.ReadFrom) (*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range f.sessions {
		if s.TokenHash != "" && s.TokenHash == tokenHash {
			return models.RestoreSession(s.Record), nil
		}
	}
	return nil, nil
}

func (f *FakeStore) RevokeIfActive(_ context.Context, id uuid.UUID, at time.Time) (*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	s, ok := f.sessions[id]
	if !ok || s.Record.RevokedAt != nil || models.RestoreSession(s.Record).IsOrphaned() {
		return nil, nil
	}
	revokedAt := at
	s.Record.RevokedAt = &revokedAt
	return models.RestoreSession(s.Record), nil
}

func (f *FakeStore) DeleteInlineSecrets(_ context.Context, sessionID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s, ok := f.sessions[sessionID]; ok {
		s.InlineSecrets = 0
	}
	return nil
}

func (f *FakeStore) Metadata(_ context.Context, sessionID uuid.UUID) ([]models.MetadataEntry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s, ok := f.sessions[sessionID]; ok {
		return append([]models.MetadataEntry(nil), s.Metadata...), nil
	}
	return nil, nil
}
