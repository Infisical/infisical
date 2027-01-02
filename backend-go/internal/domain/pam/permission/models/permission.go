package models

import (
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// RoleGrant is one role row on a membership.
type RoleGrant struct {
	Slug           string
	CustomRoleSlug string
	IsTemporary    bool
	EndsAt         *time.Time
}

// ActiveAt is false for a temporary role whose window has closed.
func (g RoleGrant) ActiveAt(now time.Time) bool {
	return !g.IsTemporary || (g.EndsAt != nil && g.EndsAt.After(now))
}

// Membership is a folder or account membership an actor holds directly or through a group.
type Membership struct {
	ID              uuid.UUID
	ActorUserID     *uuid.UUID
	ActorIdentityID *uuid.UUID
	ActorGroupID    *uuid.UUID
	IsActive        bool
	ResourceType    ResourceType
	ResourceID      string
	Roles           []RoleGrant
}

// ActiveRoles are the roles that count now: none when the membership is inactive.
func (m Membership) ActiveRoles(now time.Time) []RoleGrant {
	if !m.IsActive {
		return nil
	}
	var active []RoleGrant
	for _, r := range m.Roles {
		if r.ActiveAt(now) {
			active = append(active, r)
		}
	}
	return active
}

// Permission is what an actor may do on a folder, an account, or an account together with its folder.
type Permission struct {
	isProjectAdmin bool
	memberships    []Membership
	roles          []ResourceRole
}

// NewPermission evaluates the memberships' active roles. An unknown role slug is refused.
func NewPermission(isProjectAdmin bool, memberships []Membership, now time.Time) (*Permission, error) {
	p := &Permission{isProjectAdmin: isProjectAdmin, memberships: memberships}
	for _, m := range memberships {
		for _, g := range m.ActiveRoles(now) {
			role, err := RoleFor(g.Slug)
			if err != nil {
				return nil, err
			}
			p.roles = append(p.roles, role)
		}
	}
	return p, nil
}

// NoPermission is granted to a delegated OAuth token: PAM defines no OAuth scope rules.
func NoPermission() *Permission { return &Permission{} }

func (p *Permission) IsProjectAdmin() bool      { return p.isProjectAdmin }
func (p *Permission) Memberships() []Membership { return p.memberships }

func (p *Permission) Can(action Action) bool {
	for _, r := range p.roles {
		if r.Allows(action) {
			return true
		}
	}
	return false
}

func (p *Permission) Assert(action Action) error {
	if p.Can(action) {
		return nil
	}
	return errutil.PermissionDenied(string(action), Subject, []any{})
}

// Pack is the CASL packRules form of the held rules: one [actions, subject] pair per role.
func (p *Permission) Pack() [][]string {
	packed := make([][]string, 0, len(p.roles))
	for _, r := range p.roles {
		packed = append(packed, PackRole(r))
	}
	return packed
}

// PackRole is the role's rule in CASL packRules form: comma-joined actions, then the subject.
func PackRole(r ResourceRole) []string {
	actions := r.Actions()
	names := make([]string, len(actions))
	for i, a := range actions {
		names[i] = string(a)
	}
	return []string{strings.Join(names, ","), Subject}
}
