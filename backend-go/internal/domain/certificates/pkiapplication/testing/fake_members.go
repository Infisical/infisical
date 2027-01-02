package pkiapplicationtest

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/store"
)

// fakeActorMembership is an organization or project membership of another domain the fake reads;
// scope is the organization id or the project id.
type fakeActorMembership struct {
	scope   string
	kind    models.MemberKind
	actorID uuid.UUID
	active  bool
}

type fakeGroupMember struct {
	groupID uuid.UUID
	kind    models.MemberKind
	actorID uuid.UUID
}

// AddOrgMember records the actor's direct organization membership.
func (f *FakeStore) AddOrgMember(orgID uuid.UUID, kind models.MemberKind, actorID uuid.UUID, active bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.orgMembers = append(f.state.orgMembers, fakeActorMembership{scope: orgID.String(), kind: kind, actorID: actorID, active: active})
}

// AddProjectMember records the actor's direct project membership.
func (f *FakeStore) AddProjectMember(projectID string, kind models.MemberKind, actorID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.projectMembers = append(f.state.projectMembers, fakeActorMembership{scope: projectID, kind: kind, actorID: actorID, active: true})
}

// AddGroupMember puts a user or identity in a group.
func (f *FakeStore) AddGroupMember(groupID uuid.UUID, kind models.MemberKind, actorID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.groupMembers = append(f.state.groupMembers, fakeGroupMember{groupID: groupID, kind: kind, actorID: actorID})
}

func (m fakeMembership) member() models.Member {
	return models.Member{
		MembershipID: m.id, ApplicationID: m.applicationID, Kind: models.MemberKind(m.kind), ActorID: m.actorID,
		Role: m.role, CreatedAt: m.createdAt, UpdatedAt: m.updatedAt,
	}
}

func (f *FakeStore) ListMembers(_ context.Context, projectID string, applicationID uuid.UUID, kind *models.MemberKind) ([]models.Member, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	members := []models.Member{}
	for _, m := range f.state.memberships {
		if m.projectID == projectID && m.applicationID == applicationID && (kind == nil || models.MemberKind(m.kind) == *kind) {
			members = append(members, m.member())
		}
	}
	return members, nil
}

func (f *FakeStore) FindMember(_ context.Context, projectID string, applicationID uuid.UUID, kind models.MemberKind, actorID uuid.UUID) (*models.Member, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, m := range f.state.memberships {
		if m.projectID == projectID && m.applicationID == applicationID && models.MemberKind(m.kind) == kind && m.actorID == actorID {
			member := m.member()
			return &member, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) CountActiveMembers(_ context.Context, applicationID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.memberCount(applicationID), nil
}

func (f *FakeStore) AddMember(_ context.Context, m models.NewMember) (*models.Member, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.tick()
	row := fakeMembership{
		id: uuid.New(), projectID: m.ProjectID, applicationID: m.ApplicationID, kind: store.ActorKind(m.Kind), actorID: m.ActorID,
		role: m.Role, createdAt: now, updatedAt: now,
	}
	f.state.memberships = append(f.state.memberships, row)
	member := row.member()
	return &member, nil
}

func (f *FakeStore) SetMemberRole(_ context.Context, membershipID uuid.UUID, role string) (*models.Member, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i, m := range f.state.memberships {
		if m.id == membershipID {
			f.state.memberships[i].role = role
			member := f.state.memberships[i].member()
			return &member, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) RemoveMember(_ context.Context, membershipID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	kept := []fakeMembership{}
	for _, m := range f.state.memberships {
		if m.id != membershipID {
			kept = append(kept, m)
		}
	}
	f.state.memberships = kept
	return nil
}

func (f *FakeStore) groupsOf(kind models.MemberKind, actorID uuid.UUID) map[uuid.UUID]bool {
	groups := map[uuid.UUID]bool{}
	for _, g := range f.state.groupMembers {
		if g.kind == kind && g.actorID == actorID {
			groups[g.groupID] = true
		}
	}
	return groups
}

func (f *FakeStore) OrgPresence(_ context.Context, orgID uuid.UUID, kind models.MemberKind, actorID uuid.UUID) (models.OrgPresence, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, m := range f.state.orgMembers {
		if m.scope == orgID.String() && m.kind == kind && m.actorID == actorID {
			if m.active {
				return models.InOrg, nil
			}
			return models.DeactivatedInOrg, nil
		}
	}
	if kind == models.MemberGroup {
		return models.NotInOrg, nil
	}
	groups := f.groupsOf(kind, actorID)
	for _, m := range f.state.orgMembers {
		if m.scope == orgID.String() && m.kind == models.MemberGroup && m.active && groups[m.actorID] {
			return models.InOrg, nil
		}
	}
	return models.NotInOrg, nil
}

func (f *FakeStore) LockOrgAccess(context.Context, uuid.UUID, []uuid.UUID) error { return nil }

func (f *FakeStore) ProjectMembers(_ context.Context, projectID string, kind models.MemberKind, actorIDs []uuid.UUID) (map[uuid.UUID]bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	found := map[uuid.UUID]bool{}
	for _, id := range actorIDs {
		var groups map[uuid.UUID]bool
		if kind != models.MemberGroup {
			groups = f.groupsOf(kind, id)
		}
		for _, m := range f.state.projectMembers {
			if m.scope != projectID {
				continue
			}
			if (m.kind == kind && m.actorID == id) || (m.kind == models.MemberGroup && groups[m.actorID]) {
				found[id] = true
			}
		}
	}
	return found, nil
}
