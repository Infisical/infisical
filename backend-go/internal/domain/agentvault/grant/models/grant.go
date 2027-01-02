// Package models describes a direct grant of one Agent Vault service or skill to a project member, outside any
// access bundle. A grant is a resource-scoped membership holding the consumer role.
// Spec: backend/src/ee/services/agent-vault-grant.
package models

import (
	"fmt"
	"slices"
	"strings"
	"time"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	member "github.com/infisical/api/internal/domain/agentvault/member/models"
)

// Kind is the kind of resource a grant is on.
type Kind string

const (
	KindService Kind = "service"
	KindSkill   Kind = "skill"
)

// ConsumerRole is the role every grant holds.
const ConsumerRole = "consumer"

// ResourceType is the kind's memberships.scopeResourceType.
func (k Kind) ResourceType() string {
	switch k {
	case KindService:
		return avmodels.ResourceTypeService
	case KindSkill:
	}
	return avmodels.ResourceTypeSkill
}

// Noun names the kind in messages.
func (k Kind) Noun() string { return string(k) }

// NotFoundMessage echoes the id as the request sent it.
func (k Kind) NotFoundMessage(id string) string {
	switch k {
	case KindService:
		return fmt.Sprintf("Service with ID '%s' not found", id)
	case KindSkill:
	}
	return fmt.Sprintf("Skill with ID '%s' not found", id)
}

// AlreadyHasMessage answers a grant that lost a race with a concurrent one.
func (k Kind) AlreadyHasMessage() string {
	return "That user, machine identity, or group already has this " + k.Noun()
}

// Target is the service or skill a grant change is about.
type Target struct {
	ID   string
	Name string
}

// Grant is one actor's grant on a resource.
type Grant struct {
	MembershipID string
	Actor        member.Ref
	CreatedAt    time.Time
}

// Grantee is an actor holding a grant, as the grant list shows it.
type Grantee struct {
	member.Actor
	GrantedAt time.Time
}

// Requested names each actor once, in the order users, groups, machine identities, with its id lowercased.
func Requested(userIDs, groupIDs, identityIDs []string) []member.Ref {
	out := []member.Ref{}
	for _, kind := range []struct {
		t   member.Type
		ids []string
	}{{member.TypeUser, userIDs}, {member.TypeGroup, groupIDs}, {member.TypeMachineIdentity, identityIDs}} {
		for _, id := range kind.ids {
			ref := member.Ref{Type: kind.t, ID: strings.ToLower(id)}
			if !slices.Contains(out, ref) {
				out = append(out, ref)
			}
		}
	}
	return out
}

func describe(actor member.Ref) string {
	switch actor.Type {
	case member.TypeUser:
		return fmt.Sprintf("user '%s'", actor.ID)
	case member.TypeMachineIdentity:
		return fmt.Sprintf("machine identity '%s'", actor.ID)
	case member.TypeGroup:
	}
	return fmt.Sprintf("group '%s'", actor.ID)
}

// NotMemberMessage refuses a grant to an actor outside the project.
func NotMemberMessage(actor member.Ref) string {
	return fmt.Sprintf("The %s is not a member of this Agent Vault project. Add them under Access Control first.", describe(actor))
}

// ThroughGroupMessage refuses a grant to a user or identity who is in the project only through a group.
func ThroughGroupMessage(actor member.Ref, kind Kind) string {
	return fmt.Sprintf("The %s is in this Agent Vault project through a group. Grant the %s to the group, or add them directly under Access Control first.",
		describe(actor), kind.Noun())
}

// GoneMessage refuses a grant to an actor removed from the project while it was being written.
func GoneMessage(actor member.Ref) string {
	return fmt.Sprintf("The %s is no longer a member of this Agent Vault project. Add them under Access Control first.", describe(actor))
}

// UnconfirmedMessage refuses a batch whose members a second look could not place.
const UnconfirmedMessage = "Couldn't confirm that every user, group, and machine identity named is a member of this Agent Vault project. Send each ID once, and try again."
