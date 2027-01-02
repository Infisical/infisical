package projectmembertest

import (
	"cmp"
	"context"
	"slices"
	"strings"

	"github.com/google/uuid"
	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/models"
)

func (f *FakeStore) NewIdentity(org uuid.UUID, name string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	if f.identities == nil {
		f.identities = make(map[uuid.UUID]models.Identity)
	}
	f.identities[id] = models.Identity{ID: id, OrgID: org, Name: name, AuthMethods: []string{}}
	return id
}

func (f *FakeStore) FindIdentity(_ context.Context, id uuid.UUID) (*models.Identity, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	identity, ok := f.identities[id]
	if !ok {
		return nil, nil
	}
	return &identity, nil
}

func (f *FakeStore) IdentityHasOrgAccess(ctx context.Context, org, id uuid.UUID) (bool, error) {
	m, err := f.IdentityMember(ctx, access.OrgScope(org), id)
	return m != nil && m.IsActive(), err
}

func (*FakeStore) LockIdentityOrgAccess(context.Context, uuid.UUID, uuid.UUID) error { return nil }

func (f *FakeStore) IdentityMembershipByID(_ context.Context, id uuid.UUID) (*access.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if m, ok := f.identityMembers[id]; ok {
		return access.RestoreMembership(m), nil
	}
	return nil, nil
}

func (f *FakeStore) IdentityMember(_ context.Context, scope access.Scope, id uuid.UUID) (*access.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, m := range f.identityMembers {
		if m.Scope == scope && m.Actor.ID == id {
			return access.RestoreMembership(m), nil
		}
	}
	return nil, nil
}

func (f *FakeStore) ListIdentityMembers(_ context.Context, org uuid.UUID, project string, id *uuid.UUID, page models.IdentityPage) ([]models.IdentityMembership, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rows := make([]models.IdentityMembership, 0)
	for _, m := range f.identityMembers {
		if m.Scope != access.ProjectScope(org, project) || (id != nil && m.Actor.ID != *id) {
			continue
		}
		identity, ok := f.identities[m.Actor.ID]
		if !ok || !strings.Contains(strings.ToLower(identity.Name), strings.ToLower(page.Search)) {
			continue
		}
		r := models.IdentityMembership{Identity: identity, Membership: m}
		for _, role := range m.Roles {
			r.Roles = append(r.Roles, models.IdentityRole{RoleAssignmentRecord: role})
		}
		slices.SortStableFunc(r.Roles, func(a, b models.IdentityRole) int { return cmp.Compare(a.Role, b.Role) })
		rows = append(rows, r)
	}
	slices.SortStableFunc(rows, func(a, b models.IdentityMembership) int {
		order := cmp.Compare(a.Identity.Name, b.Identity.Name)
		if page.Descending {
			order = -order
		}
		if order == 0 {
			return cmp.Compare(a.Membership.ID.String(), b.Membership.ID.String())
		}
		return order
	})
	total := len(rows)
	rows = rows[min(total, page.Offset):]
	if page.Limit > 0 {
		rows = rows[:min(page.Limit, len(rows))]
	}
	return slices.DeleteFunc(rows, func(m models.IdentityMembership) bool { return len(m.Roles) == 0 }), total, nil
}
