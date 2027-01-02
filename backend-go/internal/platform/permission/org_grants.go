package permission

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// OrgGrant is one unexpired role or privilege an actor holds at an organization. Permissions is
// the packed rule JSON of a custom role or privilege, nil for a built-in role.
type OrgGrant struct {
	Role        string
	Permissions *string
}

// ListOrgGrants reads what an actor holds at an org, directly or through a group. member is false
// when the actor has no membership there.
func (s *Service) ListOrgGrants(ctx context.Context, actorType auth.ActorType, actorID, orgID uuid.UUID) (grants []OrgGrant, member bool, err error) {
	memberships, err := s.getPermission(ctx, &getPermissionParams{
		Scope: AccessScopeOrganization, OrgID: orgID, ActorID: actorID, ActorType: actorType,
	})
	if err != nil {
		return nil, false, errutil.DatabaseErr("getting org permission").WithErrf("ListOrgGrants(orgId=%s, actorId=%s): %w", orgID, actorID, err)
	}
	if len(memberships) == 0 {
		return nil, false, nil
	}
	for _, role := range flattenActiveRolesFromMemberships(memberships) {
		grants = append(grants, OrgGrant{Role: role.Role, Permissions: role.Permissions})
	}
	return grants, true, nil
}
