package service

import (
	"context"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// GetProjectSettings returns the project's settings; a project with none stored reads as the defaults.
func (s *Service) GetProjectSettings(ctx context.Context, actor *auth.Identity, projectID string) (*models.ProjectSettings, error) {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(ActionRead, SubjectSettings); err != nil {
		return nil, err
	}
	existing, err := s.deps.Stores.ProjectSettings.FindByProjectID(ctx, projectID)
	if err != nil || existing != nil {
		return existing, err
	}
	return models.NewProjectSettings(projectID, permission.OrgID()), nil
}

// SetExecutor chooses the gateway or gateway pool that runs the project's jobs. The caller has checked the
// actor may attach that executor.
func (s *Service) SetExecutor(ctx context.Context, actor *auth.Identity, projectID string, executor models.Executor) (*models.ProjectSettings, error) {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(ActionEdit, SubjectSettings); err != nil {
		return nil, err
	}
	var saved *models.ProjectSettings
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		settings, err := lockOrCreateProjectSettings(ctx, &st, projectID, permission.OrgID())
		if err != nil {
			return err
		}
		if err := settings.SetExecutor(executor); err != nil {
			return err
		}
		saved = settings
		return st.ProjectSettings.Save(ctx, settings)
	})
	return saved, err
}
