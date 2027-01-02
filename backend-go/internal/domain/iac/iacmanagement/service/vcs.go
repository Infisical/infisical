package service

import (
	"context"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RepositoryAccess proves the app connection can be used in the project and that its GitHub installation can read
// the branch, so a connection is never saved that could not start a run.
type RepositoryAccess interface {
	AssertBranchReadable(ctx context.Context, actor *auth.Identity, projectID string, settings models.VcsSettings) error
}

// VcsConnection is nil for a project with no repository connected.
func (s *Service) VcsConnection(ctx context.Context, actor *auth.Identity, projectID string) (*models.VcsConnection, error) {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(ActionRead, SubjectSettings); err != nil {
		return nil, err
	}
	return s.deps.Stores.VcsConnections.FindByProjectID(ctx, projectID)
}

// ConnectRepository checks the repository before anything is saved.
func (s *Service) ConnectRepository(ctx context.Context, actor *auth.Identity, projectID string, settings models.VcsSettings) (*models.VcsConnection, error) {
	if err := s.deps.Repositories.AssertBranchReadable(ctx, actor, projectID, settings); err != nil {
		return nil, err
	}
	if err := s.assertCanEditSettings(ctx, actor, projectID); err != nil {
		return nil, err
	}
	var connection *models.VcsConnection
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		if err := st.Locks.Lock(ctx, store.ProjectLockKey(projectID)); err != nil {
			return err
		}
		current, err := st.VcsConnections.FindByProjectID(ctx, projectID)
		if err != nil {
			return err
		}
		if current == nil || !current.Tracks(settings.Repository) {
			tracking, err := st.VcsConnections.CountByRepository(ctx, settings.Repository)
			if err != nil {
				return err
			}
			if tracking >= store.MaxProjectsPerRepository {
				return errutil.BadRequest("%d projects already track this repository, which is the most one repository can start runs in. Disconnect it from a project that no longer needs it, then connect it here.", store.MaxProjectsPerRepository)
			}
		}
		if current == nil {
			if connection, err = models.NewVcsConnection(projectID, settings); err != nil {
				return err
			}
			return st.VcsConnections.Insert(ctx, connection)
		}
		if err := current.Update(settings); err != nil {
			return err
		}
		connection = current
		return st.VcsConnections.Save(ctx, current)
	})
	if err != nil {
		return nil, err
	}
	return connection, nil
}

func (s *Service) DisconnectRepository(ctx context.Context, actor *auth.Identity, projectID string) (*models.VcsConnection, error) {
	if err := s.assertCanEditSettings(ctx, actor, projectID); err != nil {
		return nil, err
	}
	connection, err := s.deps.Stores.VcsConnections.FindByProjectID(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if connection == nil {
		return nil, errutil.NotFound("This project has no repository connected")
	}
	if err := s.deps.Stores.VcsConnections.Delete(ctx, connection); err != nil {
		return nil, err
	}
	return connection, nil
}
