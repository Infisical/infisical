// Package models describes who holds an Agent Vault project: the users, groups and machine identities with a
// project membership. Spec: backend/src/ee/services/agent-vault-member.
package models

import "time"

// Type is the kind of actor a member is.
type Type string

const (
	TypeUser            Type = "user"
	TypeMachineIdentity Type = "machineIdentity"
	TypeGroup           Type = "group"
)

// AllTypes is the order an unfiltered request checks kinds in.
var AllTypes = []Type{TypeUser, TypeGroup, TypeMachineIdentity}

func (t Type) Valid() bool {
	switch t {
	case TypeUser, TypeMachineIdentity, TypeGroup:
		return true
	}
	return false
}

// DefaultRole is shown for a membership with no role row.
const DefaultRole = "member"

// Actor is a user, machine identity or group as the member lists show it. Only the fields of its Type are set.
type Actor struct {
	Type Type
	ID   string

	Username               string
	Email                  *string
	FirstName              *string
	LastName               *string
	IsOrgMembershipPending bool

	// Name is a machine identity's or a group's name.
	Name                  string
	IsManagedByAgentVault bool
	OrgID                 *string
}

// Member is an actor with a membership in the project.
type Member struct {
	Actor
	Role     string
	IsActive bool
	AddedAt  time.Time
}
