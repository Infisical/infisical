package models

import (
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// MemberKind is who holds an application membership.
type MemberKind string

const (
	MemberUser     MemberKind = "user"
	MemberIdentity MemberKind = "identity"
	MemberGroup    MemberKind = "group"
)

// label names the kind in the refusals of adding a member that is already one.
func (k MemberKind) label() string {
	switch k {
	case MemberUser:
		return "user"
	case MemberIdentity:
		return "identity"
	case MemberGroup:
		return "group"
	}
	return string(k)
}

// accessLabel names the kind in the refusal of adding an actor with no project access.
func (k MemberKind) accessLabel() string {
	switch k {
	case MemberUser:
		return "user"
	case MemberIdentity:
		return "machine identity"
	case MemberGroup:
		return "group"
	}
	return string(k)
}

// RemovesApprover reports whether dropping this kind of member, or making it an auditor, also drops it
// from the application's approval policies; identities are never approvers.
func (k MemberKind) RemovesApprover() bool { return k != MemberIdentity }

// ValidateMemberRole refuses anything but a built-in application role.
func ValidateMemberRole(role string) error {
	if IsBuiltInRole(role) {
		return nil
	}
	return errutil.BadRequest("Unknown application role '%s'. Expected one of: %s, %s, %s.", role, RoleAdmin, RoleOperator, RoleAuditor)
}

// MemberDetails is what identifies a member to a person: a user's name, email and username, a
// machine identity's name and auth method, or a group's name and slug.
type MemberDetails struct {
	Kind       MemberKind
	Name       *string
	Email      *string
	Username   *string
	AuthMethod *string
	Slug       string
}

// UserDetails builds a user's details; the name is the non-blank parts of first and last name.
func UserDetails(firstName, lastName, email *string, username string) MemberDetails {
	var parts []string
	for _, part := range []*string{firstName, lastName} {
		if part != nil && strings.TrimSpace(*part) != "" {
			parts = append(parts, *part)
		}
	}
	var name *string
	if len(parts) > 0 {
		joined := strings.Join(parts, " ")
		name = &joined
	}
	return MemberDetails{Kind: MemberUser, Name: name, Email: email, Username: &username}
}

// Label is how audit logs name the member: its email, else its username, else its name.
func (d *MemberDetails) Label() *string {
	if d == nil {
		return nil
	}
	for _, v := range []*string{d.Email, d.Username, d.Name} {
		if v != nil {
			return v
		}
	}
	return nil
}

// Member is a direct membership on an application with its role.
type Member struct {
	MembershipID  uuid.UUID
	ApplicationID uuid.UUID
	Kind          MemberKind
	ActorID       uuid.UUID
	Role          string
	CustomRoleID  *uuid.UUID
	CreatedAt     time.Time
	UpdatedAt     time.Time
}

// ActorOf returns the member's actor id when it is of the kind.
func (m Member) ActorOf(kind MemberKind) *uuid.UUID {
	if m.Kind != kind {
		return nil
	}
	id := m.ActorID
	return &id
}

// NewMember is a membership about to be created.
type NewMember struct {
	OrgID         uuid.UUID
	ProjectID     string
	ApplicationID uuid.UUID
	Kind          MemberKind
	ActorID       uuid.UUID
	Role          string
}

// AlreadyMember refuses adding an actor that already holds a membership on the application.
func AlreadyMember(kind MemberKind) error {
	return errutil.BadRequest("This %s is already a member of this Application.", kind.label())
}

// NoProjectAccess refuses adding an actor that holds nothing in the project.
func NoProjectAccess(kind MemberKind) error {
	return errutil.BadRequest("This %s can't be added here yet. Grant them access under Access Control first, then assign them to the application.", kind.accessLabel())
}

// MemberNotFound refuses a member the application does not have.
func MemberNotFound(kind MemberKind, memberID, applicationID uuid.UUID) error {
	return errutil.NotFound("No application membership found for %s '%s' on application '%s'.", kind, memberID, applicationID)
}

// MemberLimitMessage describes the per-application member cap being reached.
func MemberLimitMessage(used, adding int) func(int) string {
	return func(limitMax int) string {
		if adding > 1 && used < limitMax {
			return fmt.Sprintf("Adding these %d members would take this application past the maximum of %d members. Remove members who no longer need access, or add fewer.", adding, limitMax)
		}
		return fmt.Sprintf("This application already has the maximum of %d members. Remove members who no longer need access before adding another.", limitMax)
	}
}

// OrgPresence is an actor's standing in the organization as a member can be added.
type OrgPresence int

const (
	// NotInOrg holds no membership, direct or through a group.
	NotInOrg OrgPresence = iota
	// DeactivatedInOrg holds a direct membership that is deactivated.
	DeactivatedInOrg
	// InOrg holds an active membership, direct or through an active group.
	InOrg
)

// AssertCanJoin refuses an actor that is deactivated in, or absent from, the organization.
func (p OrgPresence) AssertCanJoin() error {
	switch p {
	case InOrg:
		return nil
	case DeactivatedInOrg:
		return errutil.BadRequest("The actor is deactivated in this organization. Reactivate them before granting them access.")
	case NotInOrg:
	}
	return errutil.BadRequest("The actor is not a member of this organization. Invite them to the organization first.")
}

// LostOrgAccess refuses adding an actor that lost its organization access while it was being added.
func LostOrgAccess(actorID uuid.UUID) error {
	return errutil.BadRequest("'%s' is no longer an active member of this organization, so access was not granted.", actorID)
}
