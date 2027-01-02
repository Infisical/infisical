package accesscontroltest

import (
	"context"
	"slices"
	"sort"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeRoles is an in-memory store.Roles. It also serves as the fixtures of RunRolesContract.
type FakeRoles struct {
	mu          sync.Mutex
	roles       map[uuid.UUID]models.RoleRecord
	assignments map[uuid.UUID]int
	rootOrgs    map[uuid.UUID]uuid.UUID
}

var _ store.Roles = (*FakeRoles)(nil)

func NewFakeRoles() *FakeRoles {
	return &FakeRoles{
		roles: map[uuid.UUID]models.RoleRecord{}, assignments: map[uuid.UUID]int{}, rootOrgs: map[uuid.UUID]uuid.UUID{},
	}
}

func (f *FakeRoles) NewOrg() uuid.UUID           { return uuid.New() }
func (f *FakeRoles) NewProject(uuid.UUID) string { return uuid.NewString() }

func (f *FakeRoles) NewSubOrg(rootOrgID uuid.UUID) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.rootOrgs[id] = rootOrgID
	return id
}

// AssignRole records one membership role that uses the role.
func (f *FakeRoles) AssignRole(roleID, _ uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.assignments[roleID]++
}

// Snapshot returns a function that puts the store back as it is now, for pgtx.NewInMemoryRunner.
func (f *FakeRoles) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	roles := make(map[uuid.UUID]models.RoleRecord, len(f.roles))
	for id, record := range f.roles {
		roles[id] = record
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.roles = roles
	}
}

func (f *FakeRoles) filter(keep func(models.RoleRecord) bool) []*models.Role {
	var found []*models.Role
	for _, record := range f.roles {
		if keep(record) {
			found = append(found, models.RestoreRole(record))
		}
	}
	sort.Slice(found, func(i, j int) bool { return found[i].Slug() < found[j].Slug() })
	return found
}

func first(roles []*models.Role) *models.Role {
	if len(roles) == 0 {
		return nil
	}
	return roles[0]
}

func (f *FakeRoles) FindByID(_ context.Context, owner models.RoleOwner, id uuid.UUID, _ pgtx.ReadFrom) (*models.Role, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return first(f.filter(func(r models.RoleRecord) bool { return r.ID == id && r.Owner == owner })), nil
}

func (f *FakeRoles) FindProjectRole(_ context.Context, id uuid.UUID) (*models.Role, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return first(f.filter(func(r models.RoleRecord) bool { return r.ID == id && r.Owner.IsProject() })), nil
}

func (f *FakeRoles) FindBySlug(_ context.Context, owner models.RoleOwner, slug string) (*models.Role, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return first(f.filter(func(r models.RoleRecord) bool { return r.Slug == slug && r.Owner == owner })), nil
}

func (f *FakeRoles) FindBySlugs(_ context.Context, owner models.RoleOwner, slugs []string) ([]*models.Role, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.filter(func(r models.RoleRecord) bool { return r.Owner == owner && slices.Contains(slugs, r.Slug) }), nil
}

func (f *FakeRoles) ListByOwner(_ context.Context, owner models.RoleOwner) ([]*models.Role, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.filter(func(r models.RoleRecord) bool { return r.Owner == owner }), nil
}

func (f *FakeRoles) ListByProjects(_ context.Context, projectIDs []string) ([]*models.Role, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.filter(func(r models.RoleRecord) bool {
		return r.Owner.IsProject() && slices.Contains(projectIDs, r.Owner.ProjectID)
	}), nil
}

func (f *FakeRoles) CountAssignments(_ context.Context, roleID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.assignments[roleID], nil
}

func (f *FakeRoles) rootOf(orgID uuid.UUID) uuid.UUID {
	if root, ok := f.rootOrgs[orgID]; ok {
		return root
	}
	return orgID
}

func (f *FakeRoles) CountOrgRolesInOrgTree(_ context.Context, rootOrgID uuid.UUID, _ pgtx.ReadFrom) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	root := f.rootOf(rootOrgID)
	return len(f.filter(func(r models.RoleRecord) bool { return !r.Owner.IsProject() && f.rootOf(r.Owner.OrgID) == root })), nil
}

func (f *FakeRoles) CountProjectRoles(_ context.Context, projectID string, _ pgtx.ReadFrom) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.filter(func(r models.RoleRecord) bool { return r.Owner.ProjectID == projectID && r.Owner.IsProject() })), nil
}

func (f *FakeRoles) slugTaken(record models.RoleRecord) bool {
	return len(f.filter(func(r models.RoleRecord) bool {
		return r.ID != record.ID && r.Slug == record.Slug && r.Owner == record.Owner
	})) > 0
}

func (f *FakeRoles) Insert(_ context.Context, role *models.Role) (*models.Role, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	record := role.Record()
	if f.slugTaken(record) {
		return nil, store.ErrRoleSlugTaken(record.Slug)
	}
	f.roles[record.ID] = record
	return models.RestoreRole(record), nil
}

func (f *FakeRoles) Save(_ context.Context, role *models.Role) (*models.Role, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	record := role.Record()
	if f.slugTaken(record) {
		return nil, store.ErrRoleSlugTaken(record.Slug)
	}
	f.roles[record.ID] = record
	return models.RestoreRole(record), nil
}

func (f *FakeRoles) Delete(_ context.Context, role *models.Role) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.assignments[role.ID()] > 0 {
		return store.ErrRoleInUse()
	}
	delete(f.roles, role.ID())
	return nil
}
