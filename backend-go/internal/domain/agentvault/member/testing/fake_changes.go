package membertest

import (
	"context"
	"maps"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/member/models"
)

func ref(a models.Actor) models.Ref { return models.Ref{Type: a.Type, ID: a.ID} }

// Snapshot returns a function restoring the memberships, grants, values and access requests as they are now.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	members := slices.Clone(f.members)
	clone := func(m map[string]map[string]int) map[string]map[string]int {
		out := map[string]map[string]int{}
		for k, v := range m {
			out[k] = maps.Clone(v)
		}
		return out
	}
	grants, values := clone(f.Grants), clone(f.PersonalValues)
	requests := map[string]map[string]bool{}
	for k, v := range f.AccessRequests {
		requests[k] = maps.Clone(v)
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.members, f.Grants, f.PersonalValues, f.AccessRequests = members, grants, values, requests
	}
}

// Grant gives an actor a grant on one of the project's resources.
func (f *FakeStore) Grant(projectID string, actor models.Ref) {
	f.mu.Lock()
	defer f.mu.Unlock()
	add(f.Grants, projectID, actor.Key())
}

// SavePersonalValue records a personal value the actor saved in the project.
func (f *FakeStore) SavePersonalValue(projectID string, actor models.Ref) {
	f.mu.Lock()
	defer f.mu.Unlock()
	add(f.PersonalValues, projectID, actor.Key())
}

// RequestAccess records a user's pending access request to the project.
func (f *FakeStore) RequestAccess(projectID, userID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.AccessRequests[projectID] == nil {
		f.AccessRequests[projectID] = map[string]bool{}
	}
	f.AccessRequests[projectID][userID] = true
}

// Deactivate marks an org actor's org membership inactive.
func (f *FakeStore) Deactivate(actorID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Deactivated[actorID] = true
}

func add(m map[string]map[string]int, projectID, key string) {
	if m[projectID] == nil {
		m[projectID] = map[string]int{}
	}
	m[projectID][key]++
}

func (f *FakeStore) orgActor(orgID, id string) (models.Actor, bool) {
	for _, a := range f.orgActors[orgID] {
		if a.ID == id {
			return a, true
		}
	}
	return models.Actor{}, false
}

func (f *FakeStore) anyActor(id string) (models.Actor, bool) {
	for org := range f.orgActors {
		if a, ok := f.orgActor(org, id); ok {
			return a, true
		}
	}
	return models.Actor{}, false
}

func (f *FakeStore) UserIDsByUsername(_ context.Context, usernames []string) (map[string]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]string{}
	for _, actors := range f.orgActors {
		for _, a := range actors {
			if a.Type == models.TypeUser && slices.Contains(usernames, a.Username) {
				out[a.Username] = a.ID
			}
		}
	}
	return out, nil
}

func (f *FakeStore) UsersByAlias(context.Context, string, []string) (map[string][]string, error) {
	return map[string][]string{}, nil
}

func (f *FakeStore) OrgStanding(_ context.Context, orgID string, actors []models.Ref) (*models.OrgStanding, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	st := &models.OrgStanding{ActiveGroups: map[string]bool{}, IdentitiesWithRow: map[string]bool{}, UsersWithRow: map[string]bool{},
		ActiveUsers: map[string]bool{}, ActiveIdentities: map[string]bool{}, IdentityProject: map[string]string{}}
	for _, r := range actors {
		a, ok := f.orgActor(orgID, r.ID)
		if !ok || a.Type != r.Type {
			continue
		}
		active := !f.Deactivated[a.ID]
		switch a.Type {
		case models.TypeGroup:
			st.ActiveGroups[a.ID] = active
		case models.TypeUser:
			st.UsersWithRow[a.ID], st.ActiveUsers[a.ID] = true, active
		case models.TypeMachineIdentity:
			st.IdentitiesWithRow[a.ID], st.ActiveIdentities[a.ID] = true, active
			if p, ok := f.IdentityProject[a.ID]; ok {
				st.IdentityProject[a.ID] = p
			}
		}
	}
	return st, nil
}

func (f *FakeStore) ActorNames(_ context.Context, actors []models.Ref) (map[string]models.Name, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]models.Name{}
	for _, r := range actors {
		if a, ok := f.anyActor(r.ID); ok {
			out[r.Key()] = models.Name{Name: displayName(a), Email: a.Email}
		}
	}
	return out, nil
}

func (f *FakeStore) IdentityProjects(_ context.Context, identityIDs []string) (map[string]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]string{}
	for _, id := range identityIDs {
		if p, ok := f.IdentityProject[id]; ok {
			out[id] = p
		}
	}
	return out, nil
}

func (f *FakeStore) FindMemberships(_ context.Context, projectID string, actors []models.Ref) (map[string]models.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]models.Membership{}
	for _, m := range f.members {
		r := ref(m.member.Actor)
		if m.projectID == projectID && slices.Contains(actors, r) {
			out[r.Key()] = models.Membership{ID: m.id, Actor: r, CreatedAt: m.member.AddedAt, Roles: []string{m.member.Role}}
		}
	}
	return out, nil
}

func (f *FakeStore) LockAdmins(context.Context, string) error { return nil }

func (f *FakeStore) LockOrgAccess(_ context.Context, orgID string, userIDs, identityIDs []string) (map[string]bool, map[string]bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	active := func(ids []string) map[string]bool {
		out := map[string]bool{}
		for _, id := range ids {
			if _, ok := f.orgActor(orgID, id); ok && !f.Deactivated[id] {
				out[id] = true
			}
		}
		return out
	}
	return active(userIDs), active(identityIDs), nil
}

func (f *FakeStore) CountLiveAdmins(_ context.Context, projectID string, ids []string, outside bool) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, m := range f.members {
		if m.projectID == projectID && m.member.IsActive && m.member.Role == models.RoleAdmin && slices.Contains(ids, m.id) != outside {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) CreateMemberships(_ context.Context, orgID, projectID string, actors []models.Ref, role string) (map[string]time.Time, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]time.Time{}
	for _, r := range actors {
		a, _ := f.orgActor(orgID, r.ID)
		a.Type, a.ID = r.Type, r.ID
		now := time.Now()
		f.members = append(f.members, projectMember{id: uuid.NewString(), orgID: orgID, projectID: projectID,
			member: models.Member{Actor: a, Role: role, IsActive: true, AddedAt: now}})
		out[r.Key()] = now
	}
	return out, nil
}

func (f *FakeStore) DeleteAccessRequests(_ context.Context, projectID string, userIDs []string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, id := range userIDs {
		delete(f.AccessRequests[projectID], id)
	}
	return nil
}

func (f *FakeStore) ReplaceRoles(_ context.Context, membershipIDs []string, role string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.members {
		if slices.Contains(membershipIDs, f.members[i].id) {
			f.members[i].member.Role = role
		}
	}
	return nil
}

func (f *FakeStore) LockMemberships(context.Context, []string) error { return nil }

func (f *FakeStore) DeleteGrants(_ context.Context, projectID string, actors []models.Ref) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range actors {
		delete(f.Grants[projectID], r.Key())
	}
	return nil
}

func (f *FakeStore) DeleteMemberships(_ context.Context, ids []string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.members = slices.DeleteFunc(f.members, func(m projectMember) bool { return slices.Contains(ids, m.id) })
	return nil
}

// ClearPersonalValues keeps the values of actors still holding a grant or the admin role; groups are not expanded.
func (f *FakeStore) ClearPersonalValues(_ context.Context, projectID string, actors []models.Ref, _ []string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range actors {
		if f.Grants[projectID][r.Key()] > 0 {
			continue
		}
		admin := slices.ContainsFunc(f.members, func(m projectMember) bool {
			return m.projectID == projectID && ref(m.member.Actor) == r && m.member.Role == models.RoleAdmin
		})
		if !admin {
			delete(f.PersonalValues[projectID], r.Key())
		}
	}
	return nil
}
