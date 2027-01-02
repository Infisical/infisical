package server

import (
	"context"

	"github.com/google/uuid"

	oidcservice "github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/service"
	ssosigninhandler "github.com/infisical/api/internal/domain/platform/userfederation/ssosignin/handler"
	ssosigninservice "github.com/infisical/api/internal/domain/platform/userfederation/ssosignin/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
)

// ssoSignInHandler is mounted by the SAML, OIDC and LDAP config capabilities, which own the shared prefixes.
var ssoSignInHandler *ssosigninhandler.Handler

func init() {
	RegisterDomain(Domain{
		Name: "platform/userfederation/ssosignin",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := ssosigninservice.New(ctx, w.Logger, &ssosigninservice.Deps{
				Access: orgMemberAccess{permission: w.Services.Platform.Permission},
				OIDC:   lazyOidcGroupSync{w},
			})
			ssoSignInHandler = ssosigninhandler.New(svc)
			return nil
		},
	})
}

// orgMemberAccess ports orgPermissionService.getOrgPermission with the ParentOrganization scope, for a
// route that needs membership only.
// TODO(port): organizations — replace with the org permission service once it is on the base branch.
type orgMemberAccess struct{ permission *permission.Service }

func (a orgMemberAccess) AssertOrgMember(ctx context.Context, actor *auth.Identity, orgID string) error {
	id, err := uuid.Parse(orgID)
	if err != nil || id != actor.OrgID {
		return errutil.Forbidden("Your token is scoped to organization with ID %s, but this resource belongs to a different organization.", actor.OrgID)
	}
	_, member, err := a.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, id)
	if err != nil {
		return err
	}
	if !member {
		return errutil.Forbidden("You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.", id, actor.Actor).WithName("PermissionDenied")
	}
	return nil
}

type lazyOidcGroupSync struct{ w *Wiring }

func (l lazyOidcGroupSync) ManagesGroupMemberships(ctx context.Context, orgID uuid.UUID) (bool, error) {
	return Resolve[*oidcservice.Service](l.w, OidcConfig).ManagesGroupMemberships(ctx, orgID)
}
