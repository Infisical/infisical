package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
)

// FindProjectCommit returns the commit when it belongs to the project, nil otherwise.
func (s *Service) FindProjectCommit(ctx context.Context, id uuid.UUID, projectID string) (*models.Commit, error) {
	return s.deps.Store.FindProjectCommit(ctx, id, projectID)
}

// LatestProjectCommit returns the folder's newest commit when the folder belongs to the project.
func (s *Service) LatestProjectCommit(ctx context.Context, folderID uuid.UUID, projectID string) (*models.Commit, error) {
	return s.deps.Store.LatestProjectCommit(ctx, folderID, projectID)
}

// StateAt rebuilds the folder's resources as they were at the commit.
func (s *Service) StateAt(ctx context.Context, commit *models.Commit) (*models.State, error) {
	return s.reconstruct(ctx, s.deps.Store, commit)
}

// Compare lists what turns the folder's state at current into its state at target. Without a current commit
// every resource of target is reported as defaultType.
func (s *Service) Compare(ctx context.Context, current, target *models.Commit, defaultType models.DiffType) ([]models.Difference, error) {
	targetState, err := s.StateAt(ctx, target)
	if err != nil {
		return nil, err
	}
	if current == nil {
		return models.AllAs(targetState, defaultType, target.CommitID), nil
	}
	currentState, err := s.StateAt(ctx, current)
	if err != nil {
		return nil, err
	}
	return models.Compare(currentState, targetState, target.CommitID, target.CreatedAt), nil
}
