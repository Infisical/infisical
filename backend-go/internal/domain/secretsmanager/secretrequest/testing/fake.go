// Package secretrequesttest provides the in-memory Store and the contract every Store must pass.
package secretrequesttest

import (
	"bytes"
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/store"
)

// FakeStore is an in-memory store.Store for service tests.
type FakeStore struct {
	mu    sync.Mutex
	rows  map[string]models.Record
	orgs  map[uuid.UUID]string
	users map[uuid.UUID]models.Requester
	seq   int
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{rows: map[string]models.Record{}, orgs: map[uuid.UUID]string{}, users: map[uuid.UUID]models.Requester{}}
}

// AddOrg registers an organization name for the requester join.
func (f *FakeStore) AddOrg(id uuid.UUID, name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.orgs[id] = name
}

// AddUser registers a user for the requester join.
func (f *FakeStore) AddUser(id uuid.UUID, username string, firstName, lastName *string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.users[id] = models.Requester{Username: username, FirstName: firstName, LastName: lastName}
}

// Put stores a row as given, for tests that need rows the service cannot create (shares, expired requests).
func (f *FakeStore) Put(rec models.Record) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows[rec.ID.String()] = rec
}

// Snapshot copies the rows and returns a function that restores them.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[string]models.Record, len(f.rows))
	for k, v := range f.rows {
		saved[k] = v
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}

func (f *FakeStore) tick() time.Time {
	f.seq++
	return time.Unix(0, 0).Add(time.Duration(f.seq) * time.Millisecond)
}

func (f *FakeStore) Create(_ context.Context, req *models.Request) (*models.Request, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := req.Record()
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	rec.Requester = nil
	f.rows[rec.ID.String()] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) FindRequest(_ context.Context, id string) (*models.Request, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok || rec.Type != models.TypeRequest {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	requester := models.Requester{}
	if rec.UserID != nil {
		requester = f.users[*rec.UserID]
	}
	if rec.OrgID != nil {
		requester.OrganizationName = f.orgs[*rec.OrgID]
	}
	rec.Requester = &requester
	return models.Restore(rec), nil
}

func (f *FakeStore) FindAny(_ context.Context, id string) (*models.Request, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return models.Restore(rec), nil
}

func (f *FakeStore) owned(orgID string, owner models.Owner) []models.Record {
	var out []models.Record
	for _, rec := range f.rows {
		if rec.Type != models.TypeRequest || rec.OrgID == nil || rec.OrgID.String() != orgID {
			continue
		}
		ownerID := rec.UserID
		if owner.IsIdentity {
			ownerID = rec.IdentityID
		}
		if ownerID != nil && *ownerID == owner.ID {
			out = append(out, rec)
		}
	}
	return out
}

func (f *FakeStore) ListByOwner(_ context.Context, orgID string, owner models.Owner, offset, limit int) ([]*models.Request, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	recs := f.owned(orgID, owner)
	sort.Slice(recs, func(i, j int) bool { return recs[i].CreatedAt.After(recs[j].CreatedAt) })
	out := make([]*models.Request, 0, len(recs))
	for i := offset; i < len(recs) && len(out) < limit; i++ {
		out = append(out, models.Restore(recs[i]))
	}
	return out, nil
}

func (f *FakeStore) CountByOwner(_ context.Context, orgID string, owner models.Owner) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.owned(orgID, owner)), nil
}

func (f *FakeStore) SetValue(_ context.Context, id string, encryptedSecret []byte) (*models.Request, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok || len(rec.EncryptedSecret) > 0 {
		return nil, nil //nolint:nilnil // absent or already set, see Store
	}
	rec.EncryptedSecret = bytes.Clone(encryptedSecret)
	rec.UpdatedAt = f.tick()
	f.rows[id] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) ClearValue(_ context.Context, id string, encryptedSecret []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if ok && bytes.Equal(rec.EncryptedSecret, encryptedSecret) {
		rec.EncryptedSecret = nil
		f.rows[id] = rec
	}
	return nil
}

func (f *FakeStore) Delete(_ context.Context, id string) (*models.Request, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	delete(f.rows, id)
	return models.Restore(rec), nil
}
