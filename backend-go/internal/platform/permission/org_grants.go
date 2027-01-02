package permission

import (
	"context"
	"time"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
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
	held, err := s.grants.Get(ctx, grantHolder(actorType, actorID), accesscontrol.OrgScope(orgID))
	if err != nil {
		return nil, false, errutil.DatabaseErr("getting org permission").WithErrf("ListOrgGrants(orgId=%s, actorId=%s): %w", orgID, actorID, err)
	}
	if !held.HasMembership() {
		return nil, false, nil
	}
	for _, role := range rolesFromGrants(held.Active(time.Now())) {
		grants = append(grants, OrgGrant{Role: role.Role, Permissions: role.Permissions})
	}
	return grants, true, nil
}
