package models

import (
	"fmt"
	"time"

	"github.com/google/uuid"
)

type ActorKind string

const (
	ActorUser     ActorKind = "user"
	ActorIdentity ActorKind = "identity"
	ActorGroup    ActorKind = "group"
)

// Actor is a principal that holds memberships: a user or identity, or a group for a membership's holder.
type Actor struct {
	Kind ActorKind
	ID   uuid.UUID
}

func (a Actor) Key() string { return fmt.Sprintf("%s:%s", a.Kind, a.ID) }

// Resource is a folder or account a permission is evaluated on.
type Resource struct {
	Type ResourceType
	ID   string
}

// ActorMembership is a resource membership attributed to the actor who holds it directly or through a group.
type ActorMembership struct {
	Actor      Actor
	Membership Membership
}

// ProjectAccess is the actor's membership on the PAM project itself.
type ProjectAccess struct {
	Roles []RoleGrant
}

const noAccessRole = "no-access"

// IsAdmin is true while an admin role is active.
func (a ProjectAccess) IsAdmin(now time.Time) bool {
	for _, r := range a.Roles {
		if r.Slug == string(ProductRoleAdmin) && r.ActiveAt(now) {
			return true
		}
	}
	return false
}

// HasActiveRole is true while any role other than no-access is active.
func (a ProjectAccess) HasActiveRole(now time.Time) bool {
	for _, r := range a.Roles {
		if r.Slug != noAccessRole && r.ActiveAt(now) {
			return true
		}
	}
	return false
}
