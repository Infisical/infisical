// Package models describes a delegation: which project members a machine identity may start Agent Vault sessions on
// behalf of. A delegation is named by its machine identity and covers every member (all-members) or the users and
// groups it names (selected); a selected one that names no one reads as no delegation at all.
// Spec: backend/src/ee/services/agent-vault-delegation.
package models

import (
	"fmt"
	"strings"
	"time"
)

// Scope is whom a delegation covers.
type Scope string

const (
	ScopeAllMembers Scope = "all-members"
	ScopeSelected   Scope = "selected"
)

func (s Scope) Valid() bool {
	switch s {
	case ScopeAllMembers, ScopeSelected:
		return true
	}
	return false
}

// MaxSubjects bounds each of the user and group lists a request names.
const MaxSubjects = 100

// Row is a delegation's own row.
type Row struct {
	ID    string
	Scope Scope
}

// MachineIdentity is the identity a delegation belongs to.
type MachineIdentity struct {
	ID   string
	Name string
}

// User is a user a delegation names.
type User struct {
	ID        string
	Username  string
	Email     *string
	FirstName *string
	LastName  *string
	AddedAt   time.Time
}

// Group is a group a delegation names.
type Group struct {
	ID      string
	Name    string
	AddedAt time.Time
}

// View is a delegation as clients see it. ID stays internal: a client names a delegation by its machine identity.
type View struct {
	ID              string
	MachineIdentity MachineIdentity
	Scope           Scope
	Users           []User
	Groups          []Group
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// Membership is a project membership a delegation write locks: the identity's, or a subject's.
type Membership struct {
	ID         string
	IdentityID *string
	UserID     *string
	GroupID    *string
}

// Naming returns the memberships of the named users and groups, which is what a delegation's subject rows reference.
func Naming(memberships []Membership, userIDs, groupIDs []string) []string {
	out := []string{}
	for _, m := range memberships {
		if (m.UserID != nil && contains(userIDs, *m.UserID)) || (m.GroupID != nil && contains(groupIDs, *m.GroupID)) {
			out = append(out, m.ID)
		}
	}
	return out
}

// IdentityMembership finds the identity's own membership among those locked.
func IdentityMembership(memberships []Membership, identityID string) (Membership, bool) {
	for _, m := range memberships {
		if m.IdentityID != nil && *m.IdentityID == identityID {
			return m, true
		}
	}
	return Membership{}, false
}

func contains(ids []string, id string) bool {
	for _, candidate := range ids {
		if candidate == id {
			return true
		}
	}
	return false
}

func quoted(ids []string) string {
	parts := make([]string, len(ids))
	for i, id := range ids {
		parts[i] = "'" + id + "'"
	}
	return strings.Join(parts, ", ")
}

// NotInProjectMessage is the 404 for an identity that isn't a member of the project.
func NotInProjectMessage(identityID string) string {
	return fmt.Sprintf("Machine identity with ID '%s' is not a member of this Agent Vault project. Add it under Access Control first.", identityID)
}

// NoDelegationMessage is the 404 for an identity without a delegation.
func NoDelegationMessage(identityID string) string {
	return fmt.Sprintf("Machine identity with ID '%s' has no delegation, so it can't act on behalf of users", identityID)
}

// AlreadyAllMembersMessage refuses naming subjects on an all-members delegation.
func AlreadyAllMembersMessage(identityID string) string {
	return fmt.Sprintf("Machine identity with ID '%s' already acts on behalf of every project member. To name users and groups instead, set its scope to selected.", identityID)
}

// NothingToRemoveMessage refuses removing subjects from an all-members delegation.
func NothingToRemoveMessage(identityID string) string {
	return fmt.Sprintf("Machine identity with ID '%s' acts on behalf of every project member, so it names no users or groups to remove.", identityID)
}

// MissingGroupsMessage refuses naming groups that aren't project members.
func MissingGroupsMessage(groupIDs []string) string {
	return fmt.Sprintf("Group(s) %s are not members of this Agent Vault project. Add them under Access Control first.", quoted(groupIDs))
}

// MissingUsersMessage gives both reasons in one message, so a batch holding both is fixed in one round trip.
func MissingUsersMessage(viaGroup, strangers []string) string {
	var reasons []string
	if len(viaGroup) > 0 {
		reasons = append(reasons, fmt.Sprintf("User(s) %s are in this project through a group. Name the group instead, or add them directly under Access Control first.", quoted(viaGroup)))
	}
	if len(strangers) > 0 {
		reasons = append(reasons, fmt.Sprintf("User(s) %s are not members of this Agent Vault project. Add them under Access Control first.", quoted(strangers)))
	}
	return strings.Join(reasons, " ")
}
