package grouptest

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/group/models"
)

func (f *FakeStore) FindGroupNamesakes(_ context.Context, orgID uuid.UUID, name string) ([]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var ids []uuid.UUID
	for _, g := range f.groups {
		if g.orgs[orgID] && g.name == name {
			ids = append(ids, g.id)
		}
	}
	slices.SortFunc(ids, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	return ids[:min(2, len(ids))], nil
}

func (f *FakeStore) FindGroupDetails(_ context.Context, groupID uuid.UUID) (*models.OrgGroup, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if g := f.groups[groupID]; g != nil {
		return &models.OrgGroup{ID: g.id, OwnerOrgID: g.ownerOrg, Name: g.name, Slug: g.name, CreatedAt: g.created, UpdatedAt: g.created}, nil
	}
	return nil, nil
}

func (f *FakeStore) FindProjectScope(_ context.Context, projectID string) (*models.ProjectScope, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, p := range f.projects {
		if p.id == projectID {
			return &models.ProjectScope{ID: p.id, OrgID: p.orgID, Type: "secret-manager"}, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) FindGroupProjectMember(_ context.Context, scope access.Scope, groupID uuid.UUID) (*access.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	g := f.groups[groupID]
	if g == nil || !f.projectInOrg(scope.OrgID, scope.ProjectID) {
		return nil, nil
	}
	if m := g.memberships[scope.ProjectID]; m != nil {
		return access.RestoreMembership(m.Record()), nil
	}
	joinedAt, ok := g.projects[scope.ProjectID]
	if !ok {
		return nil, nil
	}
	record := access.MembershipRecord{
		ID: membershipID(g.id, scope.ProjectID), Scope: scope, Actor: access.Actor{Kind: access.ActorGroup, ID: groupID},
		IsActive: true, CreatedAt: joinedAt, UpdatedAt: joinedAt,
	}
	for _, role := range g.roles[scope.ProjectID] {
		record.Roles = append(record.Roles, access.RoleAssignmentRecord{ID: role.ID, Role: role.Role, CreatedAt: role.CreatedAt, UpdatedAt: role.UpdatedAt})
	}
	return access.RestoreMembership(record), nil
}

func (f *FakeStore) CountProjectGroups(_ context.Context, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, g := range f.groups {
		if _, ok := g.projects[projectID]; ok {
			count++
		}
	}
	return count, nil
}

func (f *FakeStore) CountOtherProjectAdmins(_ context.Context, scope access.Scope, exclude uuid.UUID, now time.Time) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, g := range f.groups {
		if m := g.memberships[scope.ProjectID]; m != nil && m.ID() != exclude && m.IsActive() && slices.Contains(m.BoundedRoleSlugs(now), "admin") {
			count++
		}
	}
	return count, nil
}

func (f *FakeStore) InsertGroupProjectMember(_ context.Context, member *access.Membership) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.saveGroupProjectMember(member)
	return nil
}

func (f *FakeStore) UpdateGroupProjectMember(_ context.Context, member *access.Membership) (*access.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.saveGroupProjectMember(member), nil
}

func (f *FakeStore) saveGroupProjectMember(member *access.Membership) *access.Membership {
	g := f.groups[member.Actor().ID]
	projectID := member.ProjectID()
	g.projects[projectID] = member.CreatedAt()
	g.memberships[projectID] = access.RestoreMembership(member.Record())
	g.roles[projectID] = nil
	for _, r := range member.Roles() {
		role := r.Record()
		g.roles[projectID] = append(g.roles[projectID], models.MembershipRole{
			ID: role.ID, Role: role.Role, IsTemporary: role.IsTemporary,
			CreatedAt: role.CreatedAt, UpdatedAt: role.UpdatedAt,
			TemporaryAccessStartTime: role.TemporaryAccessStartTime, TemporaryAccessEndTime: role.TemporaryAccessEndTime,
		})
	}
	return access.RestoreMembership(member.Record())
}

func (f *FakeStore) RemoveGroupProjectMember(_ context.Context, member *access.Membership) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	g := f.groups[member.Actor().ID]
	projectID := member.ProjectID()
	if _, ok := g.projects[projectID]; !ok {
		return false, nil
	}
	delete(g.projects, projectID)
	delete(g.roles, projectID)
	delete(g.memberships, projectID)
	return true, nil
}

func (*FakeStore) LockProjectGroupWrites(context.Context, string) error { return nil }
