package models

import "github.com/google/uuid"

// OwnedAttribute is an attribute with the actor it belongs to, since a project-wide read covers many.
type OwnedAttribute struct {
	Attribute
	Owner Actor
}

// ProjectMemberGrants is every member's grants in one project, read at once for member listings.
// Privileges are project-wide only, never folder grants.
type ProjectMemberGrants struct {
	memberships []*Membership
	privileges  []*Privilege
	attributes  []OwnedAttribute
}

func RestoreProjectMemberGrants(memberships []*Membership, privileges []*Privilege, attributes []OwnedAttribute) ProjectMemberGrants {
	return ProjectMemberGrants{memberships: memberships, privileges: privileges, attributes: attributes}
}

func (g ProjectMemberGrants) Memberships() []*Membership {
	return append([]*Membership(nil), g.memberships...)
}

// DirectMembers are the memberships users and identities hold themselves.
func (g ProjectMemberGrants) DirectMembers() []*Membership {
	var direct []*Membership
	for _, membership := range g.memberships {
		if membership.Actor().IsPrincipal() {
			direct = append(direct, membership)
		}
	}
	return direct
}

// GroupMembers are the memberships groups hold.
func (g ProjectMemberGrants) GroupMembers() []*Membership {
	var groups []*Membership
	for _, membership := range g.memberships {
		if _, viaGroup := membership.ViaGroupID(); viaGroup {
			groups = append(groups, membership)
		}
	}
	return groups
}

// GrantsFor returns what one actor holds. Without includeDirect only the group memberships are kept
// and the actor's own privileges are dropped too.
func (g ProjectMemberGrants) GrantsFor(actor Actor, groupIDs []uuid.UUID, includeDirect bool) ActorGrants {
	groups := make(map[uuid.UUID]bool, len(groupIDs))
	for _, id := range groupIDs {
		groups[id] = true
	}
	var held []HeldMembership
	for _, membership := range g.memberships {
		_, viaGroup := membership.ViaGroupID()
		if (viaGroup || includeDirect) && membership.IsFor(actor, groups) {
			held = append(held, membership.Held())
		}
	}
	var privileges []HeldPrivilege
	if includeDirect {
		for _, privilege := range g.privileges {
			if privilege.Holder() == actor {
				privileges = append(privileges, privilege.Held())
			}
		}
	}
	var attributes []Attribute
	for _, attribute := range g.attributes {
		if attribute.Owner == actor {
			attributes = append(attributes, attribute.Attribute)
		}
	}
	return RestoreActorGrants(held, privileges, attributes, "")
}
