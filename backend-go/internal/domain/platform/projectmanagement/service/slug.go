package service

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// ProjectIDBySlug resolves the slug of a deprecated /api/v2/workspace route in the actor's
// organization, before any permission check, as the TS DAL lookup does.
func (s *Service) ProjectIDBySlug(ctx context.Context, actor *auth.Identity, slug string) (string, error) {
	project, err := s.deps.Projects.FindProjectBySlug(ctx, actor.OrgID, slug)
	if err != nil {
		return "", err
	}
	if project == nil {
		return "", errutil.NotFound("Project with slug '%s' not found", slug)
	}
	return project.ID(), nil
}
