package service

import (
	"context"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/providers"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// EntraIDUsersInput is the app registration to list users with and the project the dynamic secret is for.
type EntraIDUsersInput struct {
	TenantID      string
	ApplicationID string
	ClientSecret  string
	ProjectSlug   string
}

// EntraIDUsers fills the dashboard's user picker. It calls Microsoft with credentials the caller passes, so a
// token narrowed by OAuth scopes is refused before anything else.
func (s *Service) EntraIDUsers(ctx context.Context, actor *auth.Identity, in EntraIDUsersInput) ([]providers.EntraUser, error) {
	if _, narrowed := actor.DelegatedOAuthScopes(); narrowed {
		return nil, errutil.Forbidden("An OAuth application with scoped access can't use this lookup. Sign in to Infisical to set up the dynamic secret.")
	}
	project, err := s.project(ctx, actor, in.ProjectSlug)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permissions.ProjectAbility(ctx, actor, project.ID)
	if err != nil {
		return nil, err
	}
	if err := ability.AssertAny(ActionReadRootCredential); err != nil {
		return nil, err
	}
	return s.deps.EntraID.Users(ctx, in.TenantID, in.ApplicationID, in.ClientSecret)
}
