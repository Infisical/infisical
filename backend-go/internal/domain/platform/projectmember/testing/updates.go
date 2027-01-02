package projectmembertest

import (
	"context"
	"slices"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func (f *FakeStore) FindProject(_ context.Context, projectID string) (*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	org, ok := f.projectOrgs[projectID]
	if !ok {
		return nil, nil
	}
	return &models.Project{ID: projectID, OrgID: org, Type: "secret-manager", Version: 3, DefaultRole: "member"}, nil
}

func (f *FakeStore) FindUser(_ context.Context, userID uuid.UUID) (*models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	user, ok := f.users[userID]
	if !ok {
		return nil, nil
	}
	return &user, nil
}

func (m *fakeMembership) restored() *access.Membership {
	if m.writeModel != nil {
		return access.RestoreMembership(m.writeModel.Record())
	}
	assigned := make([]access.RoleAssignmentRecord, 0, len(m.Roles))
	for i := range m.Roles {
		role := &m.Roles[i]
		out := access.RoleAssignmentRecord{ID: role.ID, Role: role.Role, CustomRoleID: role.CustomRoleID,
			IsTemporary: role.IsTemporary, TemporaryAccessStartTime: role.TemporaryAccessStartTime,
			TemporaryAccessEndTime: role.TemporaryAccessEndTime, CreatedAt: m.CreatedAt, UpdatedAt: m.CreatedAt}
		if role.CustomRoleSlug != nil {
			out.CustomRoleSlug = *role.CustomRoleSlug
		}
		assigned = append(assigned, out)
	}
	return access.RestoreMembership(access.MembershipRecord{
		ID: m.ID, Scope: access.ProjectScope(m.orgID, m.ProjectID), Actor: access.Actor{Kind: access.ActorUser, ID: m.User.ID},
		IsActive: true, CreatedAt: m.CreatedAt, UpdatedAt: m.CreatedAt, Roles: assigned,
	})
}

func (f *FakeStore) FindDirectMembership(_ context.Context, scope access.Scope, userID uuid.UUID) (*access.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, member := range f.memberships {
		if member.orgID == scope.OrgID && member.ProjectID == scope.ProjectID && member.User.ID == userID {
			return member.restored(), nil
		}
	}
	return nil, nil
}

func (*FakeStore) LockProjectAdmin(context.Context, string) error { return nil }

func (f *FakeStore) CountAdminHolders(_ context.Context, scope access.Scope, exclude []uuid.UUID, now time.Time) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, member := range f.memberships {
		if member.ProjectID != scope.ProjectID || slices.Contains(exclude, member.ID) {
			continue
		}
		restored := member.restored()
		if restored.IsActive() && slices.ContainsFunc(restored.Record().Roles, func(role access.RoleAssignmentRecord) bool {
			return role.Role == "admin" && (!role.IsTemporary || role.TemporaryAccessEndTime != nil && role.TemporaryAccessEndTime.After(now))
		}) {
			count++
		}
	}
	for _, member := range f.identityMembers {
		if member.Scope == scope && member.IsActive && !slices.Contains(exclude, member.ID) &&
			slices.ContainsFunc(member.Roles, func(role access.RoleAssignmentRecord) bool {
				return role.Role == "admin" && (!role.IsTemporary || role.TemporaryAccessEndTime != nil && role.TemporaryAccessEndTime.After(now))
			}) {
			count++
		}
	}
	return count, nil
}

func (f *FakeStore) SaveMembership(_ context.Context, membership *access.Membership) (*access.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.identityMembers[membership.ID()]; ok {
		f.identityMembers[membership.ID()] = membership.Record()
		return access.RestoreMembership(membership.Record()), nil
	}
	for _, existing := range f.memberships {
		if existing.ID != membership.ID() {
			continue
		}
		record := membership.Record()
		existing.writeModel = access.RestoreMembership(record)
		existing.Roles = make([]models.Role, 0, len(record.Roles))
		for _, role := range record.Roles {
			out := models.Role{ID: role.ID, Role: role.Role, CustomRoleID: role.CustomRoleID, IsTemporary: role.IsTemporary,
				TemporaryAccessStartTime: role.TemporaryAccessStartTime, TemporaryAccessEndTime: role.TemporaryAccessEndTime}
			if role.IsTemporary {
				out.TemporaryMode, out.TemporaryRange = &role.TemporaryMode, &role.TemporaryRange
			}
			if role.CustomRoleID != nil {
				out.CustomRoleSlug = &role.CustomRoleSlug
			}
			existing.Roles = append(existing.Roles, out)
		}
		return access.RestoreMembership(record), nil
	}
	return nil, errutil.NotFound("Membership with id %s not found", membership.ID())
}
