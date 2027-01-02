package models

import (
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// MemberKind is who holds a grant on a resource.
type MemberKind string

const (
	MemberUser     MemberKind = "user"
	MemberIdentity MemberKind = "identity"
	MemberGroup    MemberKind = "group"
)

func ParseMemberKind(raw string) (MemberKind, bool) {
	switch k := MemberKind(raw); k {
	case MemberUser, MemberIdentity, MemberGroup:
		return k, true
	}
	return "", false
}

// Scope is one resource's grants.
type Scope struct {
	OrgID        uuid.UUID
	ProjectID    string
	ResourceType ResourceType
	// ResourceID is lowercased: memberships.scopeResourceId is text.
	ResourceID string
}

// LockKey is the last-Admin guard key of the resource.
func (s Scope) LockKey() string { return string(s.ResourceType) + ":" + s.ResourceID }

// RoleAssignment is a role on a membership.
type RoleAssignment struct {
	Role         string
	CustomRoleID *uuid.UUID
	IsTemporary  bool
	Start, End   *time.Time
}

// IsActive reports whether the role is in force at now.
func (r RoleAssignment) IsActive(now time.Time) bool {
	if !r.IsTemporary {
		return true
	}
	return r.Start != nil && r.End != nil && !now.Before(*r.Start) && now.Before(*r.End)
}

// Membership is a direct grant on a resource with its roles.
type Membership struct {
	ID        uuid.UUID
	Kind      MemberKind
	ActorID   uuid.UUID
	IsActive  bool
	Roles     []RoleAssignment
	CreatedAt time.Time
	UpdatedAt time.Time
}

// ActiveRole is the built-in role the grant shows, or "" when none is in force.
func (m Membership) ActiveRole(now time.Time) Role {
	if !m.IsActive {
		return ""
	}
	for _, r := range m.Roles {
		if r.CustomRoleID == nil && r.IsActive(now) {
			if role, ok := ParseRole(r.Role); ok {
				return role
			}
		}
	}
	return ""
}

// HoldsPermanently reports whether a permanent role of the slug is on the membership.
func (m Membership) HoldsPermanently(role Role) bool {
	for _, r := range m.Roles {
		if r.Role == string(role) && !r.IsTemporary {
			return true
		}
	}
	return false
}

// ProductAccess is whether a grant target can act in Certificate Manager.
type ProductAccess int

const (
	NotInOrg ProductAccess = iota
	NotInProduct
	LiveInProduct
)

var targetWords = map[MemberKind][4]string{
	MemberUser:     {"user", "they aren't", "their", "them"},
	MemberIdentity: {"machine identity", "it isn't", "its", "it"},
	MemberGroup:    {"group", "it isn't", "its", "it"},
}

// AssertCanReceive refuses a target that could not act on a grant.
func (a ProductAccess) AssertCanReceive(kind MemberKind, t ResourceType) error {
	switch a {
	case LiveInProduct:
		return nil
	case NotInOrg:
		if kind == MemberGroup {
			return errutil.BadRequest("The target group does not belong to this organization, so access was not granted.")
		}
		return errutil.BadRequest("The target member is not an active member of this organization, so access was not granted.")
	case NotInProduct:
	}
	w := targetWords[kind]
	return errutil.BadRequest("This %s has no active Certificate Manager role (%s in Certificate Manager, %s temporary role expired, or %s only role is No Access), so access was not granted. Give %s an active Certificate Manager role under Access Control, then assign %s to this %s.",
		w[0], w[1], w[2], w[2], w[3], w[3], t.Label())
}

// AlreadyGranted refuses a second direct grant to the same target.
func AlreadyGranted(t ResourceType) error {
	return errutil.BadRequest("This member already has direct access to this %s. Use PATCH to update their role.", t.Label())
}

// GrantNotFound refuses a membership missing from the resource.
func GrantNotFound(membershipID uuid.UUID) error {
	return errutil.NotFound("Access grant with ID '%s' not found.", membershipID)
}

// LostOrgAccess refuses a target that lost its organization access while being granted.
func LostOrgAccess(actorID uuid.UUID) error {
	return errutil.BadRequest("'%s' is no longer an active member of this organization, so access was not granted.", actorID)
}

// Details identifies a grantee to a person.
type Details struct {
	Kind       MemberKind
	Name       *string
	Email      *string
	Username   *string
	AuthMethod *string
	Slug       string
}

// TargetLabel is how audit logs name a grantee.
func TargetLabel(actorID uuid.UUID, d *Details) string {
	if d == nil {
		return actorID.String()
	}
	candidates := []*string{d.Name}
	if d.Kind == MemberUser {
		candidates = append(candidates, d.Email, d.Username)
	}
	for _, c := range candidates {
		if c != nil && *c != "" {
			return *c
		}
	}
	return actorID.String()
}

// AdminJudgement splits the resource's permanent Admins into those who can act (live in Certificate
// Manager) and those who cannot, judged before a change.
type AdminJudgement struct {
	CanAct, CannotAct []uuid.UUID
}

func (j AdminJudgement) Counts(id uuid.UUID) bool {
	for _, c := range j.CanAct {
		if c == id {
			return true
		}
	}
	return false
}

// String is for logs.
func (j AdminJudgement) String() string {
	return fmt.Sprintf("canAct=%v cannotAct=%v", j.CanAct, j.CannotAct)
}
