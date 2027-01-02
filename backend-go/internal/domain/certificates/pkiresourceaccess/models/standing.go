package models

import "time"

// roleNoAccess is the Certificate Manager role that grants nothing.
const roleNoAccess = "no-access"

// Standing is what an actor holds in Certificate Manager, directly or through its groups: whether it can
// use the organization, its roles on the project and, when read for one resource, its grants there.
type Standing struct {
	InOrg bool
	// ProductRoles are the roles on active project memberships.
	ProductRoles []RoleAssignment
	// HasResourceMembership is true when the actor holds an active membership on the resource.
	HasResourceMembership bool
	ResourceRoles         []RoleAssignment
}

// IsProductMember reports a live Certificate Manager role: one in force other than No Access.
func (s Standing) IsProductMember(now time.Time) bool {
	for _, r := range s.ProductRoles {
		if r.IsActive(now) && r.Role != roleNoAccess {
			return true
		}
	}
	return false
}

// IsProjectAdmin reports the built-in Certificate Manager admin role in force.
func (s Standing) IsProjectAdmin(now time.Time) bool {
	for _, r := range s.ProductRoles {
		if r.IsActive(now) && r.CustomRoleID == nil && r.Role == string(RoleAdmin) {
			return true
		}
	}
	return false
}

// ProductAccess judges whether the actor, as a grant target or a resource Admin, can act.
func (s Standing) ProductAccess(now time.Time) ProductAccess {
	switch {
	case !s.InOrg:
		return NotInOrg
	case s.IsProductMember(now):
		return LiveInProduct
	}
	return NotInProduct
}

// PermissionInput is the input NewPermission builds the actor's permission on t from.
func (s Standing) PermissionInput(t ResourceType, now time.Time) PermissionInput {
	in := PermissionInput{
		ResourceType: t, HasMembership: s.HasResourceMembership,
		IsProductMember: s.IsProductMember(now), IsProjectAdmin: s.IsProjectAdmin(now),
	}
	for _, r := range s.ResourceRoles {
		if r.IsActive(now) {
			in.ActiveRoles = append(in.ActiveRoles, HeldRole{Slug: r.Role, Custom: r.CustomRoleID != nil})
		}
	}
	return in
}

// ResourceRole is a built-in role the actor holds on one resource, for "my roles".
type ResourceRole struct {
	ResourceID string
	Role       RoleAssignment
}

// MyRoles keeps the strongest built-in role in force per resource: Admin beats Operator.
func MyRoles(held []ResourceRole, now time.Time) map[string]Role {
	roles := map[string]Role{}
	for _, h := range held {
		if h.Role.CustomRoleID != nil || !h.Role.IsActive(now) {
			continue
		}
		role, ok := ParseRole(h.Role.Role)
		if !ok {
			continue
		}
		if roles[h.ResourceID] != RoleAdmin {
			roles[h.ResourceID] = role
		}
	}
	return roles
}
