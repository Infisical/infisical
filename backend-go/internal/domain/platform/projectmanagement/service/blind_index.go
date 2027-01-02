package service

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
)

type BlindIndexStatus struct {
	Status  string
	Message *string
}

// SecretBlindIndex starts and reports the backfill that indexes a project's secret values for
// duplicate detection.
type SecretBlindIndex interface {
	EnableForProject(ctx context.Context, actor *auth.Identity, projectID string) error
	ProjectStatus(ctx context.Context, actor *auth.Identity, projectID string) (*BlindIndexStatus, error)
}

func (s *Service) EnableSecretBlindIndex(ctx context.Context, actor *auth.Identity, projectID string) error {
	return s.deps.BlindIndex.EnableForProject(ctx, actor, projectID)
}

func (s *Service) SecretBlindIndexStatus(ctx context.Context, actor *auth.Identity, projectID string) (*BlindIndexStatus, error) {
	return s.deps.BlindIndex.ProjectStatus(ctx, actor, projectID)
}
