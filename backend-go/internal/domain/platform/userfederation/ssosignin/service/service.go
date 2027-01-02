// Package service holds the SSO sign-in use cases. Signing in through SAML, OIDC, LDAP or a social
// provider ends in a session issued by the shared sign-in flow (MFA, tokens, refresh cookie), which has
// no Go implementation yet, so those routes answer NotImplemented instead of half a sign-in.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// OrgAccess checks that the actor may read the org, as getOrgPermission with the ParentOrganization scope.
type OrgAccess interface {
	AssertOrgMember(ctx context.Context, actor *auth.Identity, orgID string) error
}

// GroupSyncSettings reads whether an org's active OIDC config syncs group memberships from the IdP.
type GroupSyncSettings interface {
	ManagesGroupMemberships(ctx context.Context, orgID uuid.UUID) (bool, error)
}

type Deps struct {
	Access OrgAccess
	OIDC   GroupSyncSettings
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// IsManageGroupMembershipsEnabled tells the frontend whether to hide group membership edits the IdP owns.
func (s *Service) IsManageGroupMembershipsEnabled(ctx context.Context, actor *auth.Identity, orgID string) (bool, error) {
	if err := s.deps.Access.AssertOrgMember(ctx, actor, orgID); err != nil {
		return false, err
	}
	id, err := uuid.Parse(orgID)
	if err != nil {
		return false, nil
	}
	return s.deps.OIDC.ManagesGroupMemberships(ctx, id)
}

// SignInNotPorted is the answer of every sign-in route until the shared sign-in flow is ported.
func SignInNotPorted(method string) error {
	return errutil.NotImplemented("Signing in with %s is not available on this server yet", method)
}
