// Package models holds PAM memberships: who belongs to the PAM product (a project membership) and who holds a
// role on a folder or account (a resource membership).
package models

import (
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// LastAdminRefusal is returned when a change would leave the PAM product without a live admin.
const LastAdminRefusal = "Privileged Access Manager must keep at least one admin"

// Kind is the type of actor a membership belongs to.
type Kind string

const (
	KindUser     Kind = "user"
	KindGroup    Kind = "group"
	KindIdentity Kind = "identity"
)

func (k Kind) Label() string {
	switch k {
	case KindUser:
		return "User"
	case KindGroup:
		return "Group"
	default:
		return "Identity"
	}
}

// Subject is the actor a membership is for.
type Subject struct {
	Kind Kind
	ID   uuid.UUID
}

func User(id uuid.UUID) Subject     { return Subject{Kind: KindUser, ID: id} }
func Group(id uuid.UUID) Subject    { return Subject{Kind: KindGroup, ID: id} }
func Identity(id uuid.UUID) Subject { return Subject{Kind: KindIdentity, ID: id} }

// UserID, GroupID and IdentityID return the id when the subject is of that kind.
func (s Subject) UserID() *uuid.UUID     { return s.idIf(KindUser) }
func (s Subject) GroupID() *uuid.UUID    { return s.idIf(KindGroup) }
func (s Subject) IdentityID() *uuid.UUID { return s.idIf(KindIdentity) }

func (s Subject) idIf(k Kind) *uuid.UUID {
	if s.Kind != k {
		return nil
	}
	id := s.ID
	return &id
}

// AssertNotSelf refuses a change to the caller's own user or identity membership. Groups are never the caller.
func (s Subject) AssertNotSelf(actorID uuid.UUID) error {
	if s.Kind != KindGroup && s.ID == actorID {
		return errutil.Forbidden("You cannot modify your own membership")
	}
	return nil
}

// ResourceType is the kind of PAM resource a resource membership grants a role on.
type ResourceType string

const (
	ResourceFolder  ResourceType = "pam-folder"
	ResourceAccount ResourceType = "pam-account"
)

func (t ResourceType) Label() string {
	if t == ResourceFolder {
		return "folder"
	}
	return "account"
}

type Resource struct {
	Type ResourceType
	ID   uuid.UUID
}

// Grant is one role of a membership.
type Grant struct {
	Role        string
	IsTemporary bool
	EndsAt      *time.Time
}

func (g Grant) LiveAt(now time.Time) bool {
	return !g.IsTemporary || (g.EndsAt != nil && now.Before(*g.EndsAt))
}

// TemporaryGrant is the window of a role that expires.
type TemporaryGrant struct {
	Range    string
	StartsAt time.Time
	EndsAt   time.Time
}

type Membership struct {
	ID        uuid.UUID
	Subject   Subject
	IsActive  bool
	CreatedAt time.Time
	Grants    []Grant
}

// LiveAt is true while any role still grants access; a membership whose roles all expired can be replaced.
func (m *Membership) LiveAt(now time.Time) bool {
	for _, g := range m.Grants {
		if g.LiveAt(now) {
			return true
		}
	}
	return false
}

// Member is a membership as listed, with the user's email and username.
type Member struct {
	Membership
	Email    *string
	Username *string
}

// Role is the first role, or defaultRole for a membership without one.
func (m Member) Role(defaultRole string) string {
	if len(m.Grants) == 0 {
		return defaultRole
	}
	return m.Grants[0].Role
}

// ExpiresAt is the end of the first role when it is temporary.
func (m Member) ExpiresAt() *time.Time {
	if len(m.Grants) == 0 || !m.Grants[0].IsTemporary {
		return nil
	}
	return m.Grants[0].EndsAt
}

// Expiry is a relative duration for temporary access, as the caller sent it.
type Expiry struct {
	Range    string
	Duration time.Duration
}

// ParseExpiry reads an optional relative duration ("1h", "7d") the way the `ms` package does.
func ParseExpiry(expiry *string) (*Expiry, error) {
	if expiry == nil || *expiry == "" {
		return nil, nil
	}
	d, ok := access.ParseRange(*expiry)
	if !ok || d <= 0 {
		return nil, errutil.BadRequest("Invalid expiry duration '%s'", *expiry)
	}
	return &Expiry{Range: *expiry, Duration: d}, nil
}

// StartingAt is the temporary window that starts now.
func (e Expiry) StartingAt(now time.Time) TemporaryGrant {
	return TemporaryGrant{Range: e.Range, StartsAt: now, EndsAt: now.Add(e.Duration)}
}

func AlreadyProductMember(k Kind) error {
	return errutil.BadRequest("%s is already a member of this PAM product", k.Label())
}

func NotProductMember(k Kind) error {
	return errutil.NotFound("%s is not a member of this PAM product", k.Label())
}

func AlreadyResourceMember(k Kind, t ResourceType) error {
	return errutil.BadRequest("%s is already a member of this %s", k.Label(), t.Label())
}

func NotResourceMember(k Kind, t ResourceType) error {
	return errutil.NotFound("%s is not a member of this %s", k.Label(), t.Label())
}

// UserRecord, IdentityRecord and Account are what membership rules read from other domains.
type UserRecord struct {
	ID       uuid.UUID
	Email    *string
	Username string
}

type IdentityRecord struct {
	ID        uuid.UUID
	Name      string
	OrgID     uuid.UUID
	ProjectID *string
}

type Account struct {
	ID        uuid.UUID
	ProjectID string
	FolderID  *uuid.UUID
}
