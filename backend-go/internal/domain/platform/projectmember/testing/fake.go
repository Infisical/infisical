// Package projectmembertest holds the in-memory project member store and the contract every
// project member store meets.
package projectmembertest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/store"
)

type fakeMembership struct {
	models.Membership
	orgID uuid.UUID
	ghost bool
}

// FakeStore is an in-memory store.Store. Its seed methods satisfy Fixtures.
type FakeStore struct {
	mu          sync.Mutex
	clock       time.Time
	projectOrgs map[string]uuid.UUID
	users       map[uuid.UUID]models.User
	ghosts      map[uuid.UUID]bool
	memberships []*fakeMembership
}

var (
	_ store.Store = (*FakeStore)(nil)
	_ Fixtures    = (*FakeStore)(nil)
)

func NewFakeStore() *FakeStore {
	return &FakeStore{
		clock: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), projectOrgs: map[string]uuid.UUID{},
		users: map[uuid.UUID]models.User{}, ghosts: map[uuid.UUID]bool{},
	}
}

func (f *FakeStore) NewOrg() uuid.UUID { return uuid.New() }

func (f *FakeStore) NewProject(orgID uuid.UUID) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.projectOrgs[id] = orgID
	return id
}

func (f *FakeStore) NewUser(username string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	u := models.User{ID: uuid.New(), Username: username, Email: &username}
	f.users[u.ID] = u
	return u.ID
}

func (f *FakeStore) NewGhostUser() uuid.UUID {
	id := f.NewUser("ghost-" + uuid.NewString())
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ghosts[id] = true
	return id
}

func (f *FakeStore) AddMember(projectID string, userID uuid.UUID, roles ...string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.clock = f.clock.Add(time.Second)
	m := &fakeMembership{
		Membership: models.Membership{ID: uuid.New(), ProjectID: projectID, User: f.users[userID], CreatedAt: f.clock},
		orgID:      f.projectOrgs[projectID], ghost: f.ghosts[userID],
	}
	for _, role := range roles {
		m.Roles = append(m.Roles, models.Role{ID: uuid.New(), Role: role})
	}
	f.memberships = append(f.memberships, m)
	return m.ID
}

func (f *FakeStore) GrantCustomRole(membershipID uuid.UUID, slug string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	roleID := uuid.New()
	for _, m := range f.memberships {
		if m.ID == membershipID {
			m.Roles = append(m.Roles, models.Role{ID: uuid.New(), Role: "custom", CustomRoleID: &roleID, CustomRoleName: &slug, CustomRoleSlug: &slug})
		}
	}
}

func (f *FakeStore) visible(m *fakeMembership, orgID uuid.UUID, projectID string) bool {
	return m.orgID == orgID && m.ProjectID == projectID && !m.ghost && len(m.Roles) > 0
}

func (f *FakeStore) ListByProject(_ context.Context, orgID uuid.UUID, projectID string) ([]models.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Membership{}
	for _, m := range f.memberships {
		if f.visible(m, orgID, projectID) {
			copied := m.Membership
			copied.Roles = slices.Clone(m.Roles)
			out = append(out, copied)
		}
	}
	return out, nil
}

func (f *FakeStore) FindByUser(ctx context.Context, orgID uuid.UUID, projectID string, userID uuid.UUID) (*models.Membership, error) {
	memberships, err := f.ListByProject(ctx, orgID, projectID)
	if err != nil {
		return nil, err
	}
	for i := range memberships {
		if memberships[i].User.ID == userID {
			return &memberships[i], nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
}

func (f *FakeStore) FindMemberUserID(_ context.Context, orgID, membershipID uuid.UUID) (*uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, m := range f.memberships {
		if m.ID == membershipID && m.orgID == orgID {
			userID := m.User.ID
			return &userID, nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
}
