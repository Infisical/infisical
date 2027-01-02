// Package groupexittest holds the in-memory group exit store and its contract.
package groupexittest

import (
	"context"
	"slices"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/groupexit/store"
)

type privilege struct {
	projectID string
	actorID   uuid.UUID
	grantID   *uuid.UUID
}

type projectKey struct {
	projectID  string
	receiverID uuid.UUID
}

type fakeState struct {
	roots      map[uuid.UUID]uuid.UUID
	projects   map[string]uuid.UUID
	members    map[string][]uuid.UUID
	privileges []privilege
	keys       []projectKey
	values     map[string][]uuid.UUID
}

// FakeStore is an in-memory Store. Reach counts direct project memberships only; groups are left to the
// Postgres contract.
type FakeStore struct {
	mu     sync.Mutex
	state  fakeState
	Locked [][]uuid.UUID
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{state: fakeState{roots: map[uuid.UUID]uuid.UUID{}, projects: map[string]uuid.UUID{},
		members: map[string][]uuid.UUID{}, values: map[string][]uuid.UUID{}}}
}

func (f *FakeStore) clone() fakeState {
	c := fakeState{roots: map[uuid.UUID]uuid.UUID{}, projects: map[string]uuid.UUID{}, members: map[string][]uuid.UUID{},
		privileges: slices.Clone(f.state.privileges), keys: slices.Clone(f.state.keys), values: map[string][]uuid.UUID{}}
	for k, v := range f.state.roots {
		c.roots[k] = v
	}
	for k, v := range f.state.projects {
		c.projects[k] = v
	}
	for k, v := range f.state.members {
		c.members[k] = slices.Clone(v)
	}
	for k, v := range f.state.values {
		c.values[k] = slices.Clone(v)
	}
	return c
}

// Snapshot is the restore hook for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	saved := f.clone()
	f.mu.Unlock()
	return func() {
		f.mu.Lock()
		f.state = saved
		f.mu.Unlock()
	}
}

func (f *FakeStore) NewOrg() uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.state.roots[id] = id
	return id
}

func (f *FakeStore) NewProject(orgID uuid.UUID) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.state.projects[id] = orgID
	return id
}

func (f *FakeStore) NewUser() uuid.UUID { return uuid.New() }

func (f *FakeStore) AddProjectMember(projectID string, userID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.members[projectID] = append(f.state.members[projectID], userID)
}

func (f *FakeStore) AddPrivilege(projectID string, userID uuid.UUID, grantID *uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.privileges = append(f.state.privileges, privilege{projectID: projectID, actorID: userID, grantID: grantID})
}

func (f *FakeStore) AddProjectKey(projectID string, receiverID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.keys = append(f.state.keys, projectKey{projectID: projectID, receiverID: receiverID})
}

func (f *FakeStore) AddPersonalValue(projectID string, actorID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.values[projectID] = append(f.state.values[projectID], actorID)
}

func (f *FakeStore) CountPrivileges(userID uuid.UUID) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, p := range f.state.privileges {
		if p.actorID == userID {
			n++
		}
	}
	return n
}

func (f *FakeStore) CountProjectKeys(userID uuid.UUID) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, k := range f.state.keys {
		if k.receiverID == userID {
			n++
		}
	}
	return n
}

func (f *FakeStore) CountPersonalValues(actorID uuid.UUID) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, actors := range f.state.values {
		for _, a := range actors {
			if a == actorID {
				n++
			}
		}
	}
	return n
}

func (f *FakeStore) reaches(projectID string, actorID uuid.UUID) bool {
	return slices.Contains(f.state.members[projectID], actorID)
}

func (f *FakeStore) inOrg(projectID string, orgID uuid.UUID) bool {
	return f.state.projects[projectID] == orgID
}

func (f *FakeStore) FindRootOrgID(_ context.Context, orgID uuid.UUID) (*uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	root, ok := f.state.roots[orgID]
	if !ok {
		return nil, nil
	}
	return &root, nil
}

func (f *FakeStore) LockOrgAccess(_ context.Context, _ uuid.UUID, actorIDs []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Locked = append(f.Locked, slices.Clone(actorIDs))
	return nil
}

func (f *FakeStore) DeleteUnreachablePrivileges(_ context.Context, orgID uuid.UUID, userIDs, identityIDs []uuid.UUID) ([]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	actors := append(slices.Clone(userIDs), identityIDs...)
	var grants []uuid.UUID
	f.state.privileges = slices.DeleteFunc(f.state.privileges, func(p privilege) bool {
		gone := slices.Contains(actors, p.actorID) && f.inOrg(p.projectID, orgID) && !f.reaches(p.projectID, p.actorID)
		if gone && p.grantID != nil {
			grants = append(grants, *p.grantID)
		}
		return gone
	})
	return grants, nil
}

func (f *FakeStore) DeleteUnreachableProjectKeys(_ context.Context, orgID uuid.UUID, userIDs []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.keys = slices.DeleteFunc(f.state.keys, func(k projectKey) bool {
		return slices.Contains(userIDs, k.receiverID) && f.inOrg(k.projectID, orgID) && !f.reaches(k.projectID, k.receiverID)
	})
	return nil
}

// ClearAgentVaultPersonalValues treats a direct project membership as holding every service.
func (f *FakeStore) ClearAgentVaultPersonalValues(_ context.Context, orgID uuid.UUID, userIDs, identityIDs []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	actors := append(slices.Clone(userIDs), identityIDs...)
	for projectID, owners := range f.state.values {
		if !f.inOrg(projectID, orgID) {
			continue
		}
		f.state.values[projectID] = slices.DeleteFunc(owners, func(a uuid.UUID) bool {
			return slices.Contains(actors, a) && !f.reaches(projectID, a)
		})
	}
	return nil
}
