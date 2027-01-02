// Package models holds the shapes the SCIM protocol reads an org's directory in: its user
// memberships, named by the alias the identity provider knows each person by, and the groups the
// org owns. They are read-only views over tables other domains own, so they carry no rules.
package models

import (
	"time"

	"github.com/google/uuid"
)

// AliasType is the SSO type an org's SCIM aliases are kept under.
type AliasType string

const (
	AliasSAML AliasType = "saml"
	AliasOIDC AliasType = "oidc"
)

// Member is one user membership of the org.
type Member struct {
	MembershipID uuid.UUID
	UserID       uuid.UUID
	// ExternalID is the identity provider's id for the person, nil when they have no alias.
	ExternalID *string
	Username   string
	Email      *string
	FirstName  *string
	LastName   *string
	IsActive   bool
	CreatedAt  time.Time
	UpdatedAt  time.Time
}

// SCIMUserName is the name the identity provider knows the member by.
func (m *Member) SCIMUserName() string {
	if m.ExternalID != nil {
		return *m.ExternalID
	}
	return m.Username
}

// Group is a group the org owns.
type Group struct {
	ID        uuid.UUID
	Name      string
	CreatedAt time.Time
	UpdatedAt time.Time
}

// GroupMember is a group's member, by the org membership SCIM names them with.
type GroupMember struct {
	MembershipID uuid.UUID
	FirstName    *string
	LastName     *string
}
