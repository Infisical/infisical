package auth

import (
	"context"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// ActorKind is a kind of actor that can hold access: a user, an identity or a group.
type ActorKind string

const (
	ActorKindUser     ActorKind = ActorKind(ActorTypeUser)
	ActorKindIdentity ActorKind = ActorKind(ActorTypeIdentity)
	// ActorKindGroup holds access but never calls the API.
	ActorKindGroup ActorKind = "group"
)

// ActorRef names one actor that can hold access (Actor in domains/lib/actor-context).
type ActorRef struct {
	Kind ActorKind
	ID   string
}

// Label is the word used for the actor in messages ("User must have at least one permanent role").
func (a ActorRef) Label() string {
	switch a.Kind {
	case ActorKindUser:
		return "User"
	case ActorKindIdentity:
		return "Identity"
	case ActorKindGroup:
		return "Group"
	default:
		return ""
	}
}

// IsPrincipal reports whether the actor is permission-checked as itself.
func (a ActorRef) IsPrincipal() bool { return a.Kind == ActorKindUser || a.Kind == ActorKindIdentity }

func (a ActorRef) Key() string { return string(a.Kind) + ":" + a.ID }

// Equals compares ids case-insensitively: every actor id is a uuid, and
// Postgres returns uuids lowercased whatever case the caller sent.
func (a ActorRef) Equals(other ActorRef) bool {
	return a.Kind == other.Kind && strings.EqualFold(a.ID, other.ID)
}

// EffectiveActor is the caller, or inside projectID the actor whose
// privileges it assumed there. An empty projectID always gives the caller.
// It refuses a caller that cannot hold access (a service token, a gateway).
func EffectiveActor(ctx context.Context, id *Identity, projectID string) (ActorRef, error) {
	if id == nil || (id.Actor != ActorTypeUser && id.Actor != ActorTypeIdentity) {
		return ActorRef{}, errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	if projectID != "" {
		if assumed := AssumedPrivilegeFromContext(ctx); assumed != nil && assumed.RequesterID == id.ActorID && assumed.ProjectID == projectID {
			return ActorRef{Kind: ActorKind(assumed.ActorType), ID: assumed.ActorID.String()}, nil
		}
	}
	return ActorRef{Kind: ActorKind(id.Actor), ID: id.ActorID.String()}, nil
}

// DelegatedOAuthScopes is what narrows every permission built during the
// request. ok is false when the request is not narrowed: not an OAuth token,
// or a fully delegated one. A narrowed token with no scopes returns an empty list.
func (id *Identity) DelegatedOAuthScopes() (scopes []string, ok bool) {
	if id == nil || id.OAuthClientID == "" || id.OAuthScopes == nil {
		return nil, false
	}
	return id.OAuthScopes, true
}

// IsScopedToOrg reports whether the request is scoped to an organization.
// A user session that has not picked one yet is not.
func (id *Identity) IsScopedToOrg() bool { return id != nil && id.OrgID != uuid.Nil }

// RequireOrg refuses a request that is not scoped to an organization.
func (id *Identity) RequireOrg() error {
	if !id.IsScopedToOrg() {
		return errutil.BadRequest("This request is not scoped to an organization. Select an organization and try again.")
	}
	return nil
}

// InvitingOrgID is the organization that invited a user who has not accepted
// yet: the one the signup token was issued for, and only while it is still
// one of the user's pending invitations, since the token outlives the
// invitation. A user can be invited by several organizations before
// accepting, so nothing is inferred from the memberships alone; "" attributes
// the signup to no organization.
func InvitingOrgID(pendingInviteOrgIDs []string, invitedOrgID string) string {
	if invitedOrgID != "" && slices.Contains(pendingInviteOrgIDs, invitedOrgID) {
		return invitedOrgID
	}
	return ""
}
