package apiauth

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// This file ports the actor contexts built outside a request
// (actorContextService forPrincipal, forSession and system): queues, crons
// and consumers scope a principal to an organization here, since no auth
// middleware did it for them.

// ForPrincipal returns a copy of principal scoped to orgID. It refuses an
// organization that does not exist.
func (a *ApiAuthenticator) ForPrincipal(ctx context.Context, principal *auth.Identity, orgID uuid.UUID) (*auth.Identity, error) {
	org, err := a.findOrgByID(ctx, orgID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization").WithErrf("ForPrincipal(orgId=%s): %w", orgID, err)
	}
	if org == nil {
		return nil, errutil.NotFound("Organization with ID '%s' not found", orgID)
	}
	scoped := *principal
	scoped.OrgID, scoped.RootOrgID, scoped.ParentOrgID, scoped.OrgName = resolveOrgHierarchy(org)
	return &scoped, nil
}

// ForSession is ForPrincipal for a user session used outside its own request
// (stream refresh, callback, queued job): the organization's sign-in policy
// is checked again, because it may have changed since the session was let in.
func (a *ApiAuthenticator) ForSession(ctx context.Context, principal *auth.Identity, orgID uuid.UUID) (*auth.Identity, error) {
	scoped, err := a.ForPrincipal(ctx, principal, orgID)
	if err != nil {
		return nil, err
	}
	if scoped.Actor != auth.ActorTypeUser || a.orgPolicies == nil {
		return scoped, nil
	}
	refusal, err := a.findSsoRefusal(ctx, scoped)
	if err != nil {
		return nil, err
	}
	if refusal == nil {
		return scoped, nil
	}
	denied := errutil.Forbidden("%s", refusal.Message)
	if refusal.Name == auth.ForeignSsoSessionErrorName {
		denied = denied.WithName(refusal.Name)
	}
	return nil, denied
}

// System returns the platform acting in orgID on nobody's behalf.
func (a *ApiAuthenticator) System(ctx context.Context, orgID uuid.UUID) (*auth.Identity, error) {
	return a.ForPrincipal(ctx, auth.PlatformIdentity(), orgID)
}
