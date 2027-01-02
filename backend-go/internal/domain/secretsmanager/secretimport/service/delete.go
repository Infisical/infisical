package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type DeleteInput struct {
	ID          uuid.UUID
	ProjectID   string
	Environment string
	Path        string
}

// Delete removes an import. Deleting a replication import also deletes its reserved import and the
// folder its secrets were copied to.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, in DeleteInput) (*Detailed, error) {
	if _, err := s.assert(ctx, actor, in.ProjectID, ActionDelete, in.Environment, in.Path); err != nil {
		return nil, err
	}
	folder, err := s.folder(ctx, in.ProjectID, in.Environment, in.Path)
	if err != nil {
		return nil, err
	}

	var result *Detailed
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		deleted, err := st.Imports.Delete(ctx, folder.ID, in.ID)
		if err != nil {
			return err
		}
		if deleted == nil {
			return errutil.NotFound("Secret import with folder ID '%s' not found", in.ID)
		}
		slots := 1
		if deleted.IsReplication() {
			slots = 2
			if err := s.deleteReplicationFolder(ctx, st, tx, in, folder, deleted); err != nil {
				return err
			}
		}
		if err := st.Imports.Shift(ctx, folder.ID, deleted.Position(), -1, slots); err != nil {
			return err
		}
		if err := s.deps.Events.ImportModified(ctx, tx, ImportModified{
			ImportID: deleted.ID(), ProjectID: in.ProjectID, Environment: in.Environment, SecretPath: folder.Path, Type: ModificationDeleted,
		}); err != nil {
			return err
		}
		source, err := s.deps.Environments.FindByID(ctx, deleted.ImportEnv())
		if err != nil {
			return err
		}
		if source == nil {
			return errutil.NotFound("The requested entity is not found")
		}
		result = &Detailed{Import: deleted, Source: *source}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := s.afterWrite(ctx, actor, in.ProjectID, folder, in.Path); err != nil {
		return nil, err
	}
	return result, nil
}

func (s *Service) deleteReplicationFolder(ctx context.Context, st Stores, tx *pgtx.Tx, in DeleteInput, folder *Folder, deleted *models.Import) error {
	reservedPath := deleted.ReplicationFolderPath(in.Path)
	folderID, err := st.Folders.DeleteAt(ctx, in.ProjectID, in.Environment, reservedPath)
	if err != nil || folderID == nil {
		return err
	}
	all, err := st.Imports.ListAllInFolder(ctx, folder.ID)
	if err != nil {
		return err
	}
	for _, imp := range all {
		if imp.IsReserved() && imp.ImportEnv() == folder.Environment.ID && imp.ImportPath() == reservedPath {
			if _, err := st.Imports.Delete(ctx, folder.ID, imp.ID()); err != nil {
				return err
			}
		}
	}
	return s.deps.Events.FolderDeleted(ctx, tx, FolderDeleted{
		FolderID: *folderID, ProjectID: in.ProjectID, Environment: in.Environment, SecretPath: models.CanonicalPath(reservedPath),
	})
}
