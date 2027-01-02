package accesscontroltest

import (
	"bytes"
	"context"
	"sort"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeGroups is an in-memory store.Groups.
type FakeGroups struct {
	mu       sync.Mutex
	groups   map[uuid.UUID]models.GroupRecord
	rootOrgs map[uuid.UUID]uuid.UUID
}

var _ store.Groups = (*FakeGroups)(nil)

func NewFakeGroups() *FakeGroups {
	return &FakeGroups{groups: map[uuid.UUID]models.GroupRecord{}, rootOrgs: map[uuid.UUID]uuid.UUID{}}
}

func (f *FakeGroups) NewOrg() uuid.UUID { return uuid.New() }

func (f *FakeGroups) NewSubOrg(rootOrgID uuid.UUID) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.rootOrgs[id] = rootOrgID
	return id
}

// Snapshot returns a function that puts the store back as it is now, for pgtx.NewInMemoryRunner.
func (f *FakeGroups) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.GroupRecord, len(f.groups))
	for id, record := range f.groups {
		saved[id] = record
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.groups = saved
	}
}

func (f *FakeGroups) put(group *models.Group) (*models.Group, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	record := group.Record()
	for id, other := range f.groups {
		if id != record.ID && other.OrgID == record.OrgID && (other.Name == record.Name || other.Slug == record.Slug) {
			return nil, store.ErrGroupNameOrSlugTaken()
		}
	}
	f.groups[record.ID] = record
	return models.RestoreGroup(record), nil
}

func (f *FakeGroups) Insert(_ context.Context, group *models.Group) (*models.Group, error) {
	return f.put(group)
}

func (f *FakeGroups) Save(_ context.Context, group *models.Group) (*models.Group, error) {
	return f.put(group)
}

// filter returns the matching groups ordered by id the way Postgres orders uuids.
func (f *FakeGroups) filter(keep func(models.GroupRecord) bool) []*models.Group {
	f.mu.Lock()
	defer f.mu.Unlock()
	var found []*models.Group
	for _, record := range f.groups {
		if keep(record) {
			found = append(found, models.RestoreGroup(record))
		}
	}
	sort.Slice(found, func(i, j int) bool {
		a, b := found[i].ID(), found[j].ID()
		return bytes.Compare(a[:], b[:]) < 0
	})
	return found
}

func firstGroup(groups []*models.Group) *models.Group {
	if len(groups) == 0 {
		return nil
	}
	return groups[0]
}

func (f *FakeGroups) FindByIDForUpdate(_ context.Context, id uuid.UUID) (*models.Group, error) {
	return firstGroup(f.filter(func(r models.GroupRecord) bool { return r.ID == id })), nil
}

func (f *FakeGroups) FindOwnedByOrg(_ context.Context, orgID, id uuid.UUID) (*models.Group, error) {
	return firstGroup(f.filter(func(r models.GroupRecord) bool { return r.ID == id && r.OrgID == orgID })), nil
}

func (f *FakeGroups) FindOwnedByOrgByName(_ context.Context, orgID uuid.UUID, name string) (*models.Group, error) {
	return firstGroup(f.filter(func(r models.GroupRecord) bool { return r.Name == name && r.OrgID == orgID })), nil
}

func (f *FakeGroups) owned(query store.OwnGroupsQuery) []*models.Group {
	return f.filter(func(r models.GroupRecord) bool {
		return r.OrgID == query.OrgID && (query.Name == nil || r.Name == *query.Name) && (query.ID == nil || r.ID == *query.ID)
	})
}

func (f *FakeGroups) ListOwnedByOrg(_ context.Context, query store.OwnGroupsQuery, offset, limit int) ([]*models.Group, error) {
	groups := f.owned(query)
	if offset > 0 {
		groups = groups[min(offset, len(groups)):]
	}
	if limit > 0 {
		groups = groups[:min(limit, len(groups))]
	}
	return groups, nil
}

func (f *FakeGroups) CountOwnedByOrg(_ context.Context, query store.OwnGroupsQuery) (int, error) {
	return len(f.owned(query)), nil
}

func (f *FakeGroups) CountInOrgTree(_ context.Context, orgID uuid.UUID, _ pgtx.ReadFrom) (int, error) {
	rootOf := func(id uuid.UUID) uuid.UUID {
		if root, ok := f.rootOrgs[id]; ok {
			return root
		}
		return id
	}
	f.mu.Lock()
	root := rootOf(orgID)
	f.mu.Unlock()
	return len(f.filter(func(r models.GroupRecord) bool { return rootOf(r.OrgID) == root })), nil
}
