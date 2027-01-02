// Package mappingtest holds the in-memory store and the contract every store must pass.
package mappingtest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeStore struct {
	mu   sync.Mutex
	rows []models.Row
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore { return &FakeStore{} }

// Snapshot captures the state and returns a function that puts it back (for pgtx.NewInMemoryRunner).
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := slices.Clone(f.rows)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}

func (f *FakeStore) FindByOrgID(_ context.Context, orgID uuid.UUID, _ pgtx.ReadFrom) (*models.Mappings, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var found []models.Row
	for _, r := range f.rows {
		if r.OrgID == orgID {
			found = append(found, r)
		}
	}
	return models.Restore(orgID, found), nil
}

func (f *FakeStore) LockOrgMappings(context.Context, uuid.UUID) error { return nil }

func (f *FakeStore) Replace(_ context.Context, current, next *models.Mappings) (*models.Mappings, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	orgID := current.OrgID()
	nextByName := map[string]models.Row{}
	for _, r := range next.Rows() {
		nextByName[r.GroupName] = r
	}
	now := time.Now().UTC()
	var kept, saved []models.Row
	stored := map[string]bool{}
	for _, r := range f.rows {
		if r.OrgID != orgID {
			kept = append(kept, r)
			continue
		}
		replacement, ok := nextByName[r.GroupName]
		if !ok {
			continue
		}
		r.Role, r.RoleID = replacement.Role, replacement.RoleID
		kept, saved = append(kept, r), append(saved, r)
		stored[r.GroupName] = true
	}
	for _, r := range next.Rows() {
		if !stored[r.GroupName] {
			r.OrgID, r.CreatedAt, r.UpdatedAt = orgID, now, now
			kept, saved = append(kept, r), append(saved, r)
		}
	}
	f.rows = kept
	return models.Restore(orgID, saved), nil
}

func (f *FakeStore) RenameGroup(_ context.Context, orgID uuid.UUID, from, to string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.rows {
		if f.rows[i].OrgID == orgID && f.rows[i].GroupName == from {
			f.rows[i].GroupName = to
		}
	}
	return nil
}
