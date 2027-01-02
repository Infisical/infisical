package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type DeleteInput struct {
	ProjectID   string
	Environment string
	Path        string
	IDOrName    string
	// Force deletes a folder that still holds secrets or folders.
	Force bool
}

// Delete removes a folder and, through the schema's cascades, everything below it.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, in DeleteInput) (*models.Folder, error) {
	ability, err := s.assert(ctx, actor, in.ProjectID, ActionDelete, in.Environment, in.Path)
	if err != nil {
		return nil, err
	}
	env, err := s.deps.Environments.FindBySlug(ctx, in.ProjectID, in.Environment)
	if err != nil {
		return nil, err
	}
	if env == nil {
		return nil, errutil.NotFound("Environment with slug '%s' not found", in.Environment)
	}
	commitActor, err := s.deps.Actors.CommitActor(ctx, actor)
	if err != nil {
		return nil, err
	}

	var deleted *models.Folder
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		parent, tree, err := resolve(ctx, st.Folders, env.ID, in.Path)
		if err != nil {
			return err
		}
		if parent == nil {
			return errutil.NotFound("Folder with path '%s' in environment with slug '%s' not found", in.Path, in.Environment)
		}
		target, err := findChild(ctx, st, env.ID, parent.ID(), in.IDOrName)
		if err != nil {
			return err
		}
		if target == nil {
			return errutil.NotFound("Target folder not found")
		}
		if tree.Root() == nil {
			return errutil.NotFound("Root folder not found")
		}
		subtree, err := subtreePaths(tree, target.ID())
		if err != nil || len(subtree) == 0 {
			return errutil.NotFound("Target folder path not found")
		}
		if err := assertSubtreeDeleteAllowed(ability, in.Environment, subtree); err != nil {
			return err
		}
		if err := st.Folders.LockForUpdate(ctx, ids(subtree)); err != nil {
			return err
		}
		if err := assertNoOpenChangeRequests(ctx, st, ability, subtree, "delete"); err != nil {
			return err
		}

		if !in.Force {
			holds, err := st.Guards.HoldsSecrets(ctx, target.ID())
			if err != nil {
				return err
			}
			hasChildren, err := st.Folders.HasChildren(ctx, target.ID())
			if err != nil {
				return err
			}
			if holds || hasChildren {
				return errutil.BadRequest("Cannot delete folder \"%s\" because it contains resources. Use forceDelete=true to delete it forcefully.", target.Name()).WithName("deleteFolder")
			}
		}

		versionID, err := st.Folders.LatestVersionID(ctx, target.ID())
		if err != nil {
			return err
		}
		if deleted, err = st.Folders.Delete(ctx, target.ID()); err != nil {
			return err
		}
		if deleted == nil {
			return errutil.NotFound("Folder with ID '%s' not found", in.IDOrName)
		}
		if versionID != nil {
			if err := commit(ctx, st.Folders, commitActor, "Folder deleted", parent.ID(), env.ID,
				[]models.Change{{Type: models.ChangeDelete, FolderVersionID: *versionID}}); err != nil {
				return err
			}
		}
		parentPath, err := tree.Path(parent.ID())
		if err != nil {
			return err
		}
		return s.deps.Events.FoldersModified(ctx, tx, []FolderModified{{
			FolderID: deleted.ID(), ProjectID: in.ProjectID, Environment: in.Environment,
			SecretPath: models.JoinPath(parentPath, deleted.Name()), Type: ModificationDeleted,
		}})
	})
	if err != nil {
		return nil, err
	}
	if err := s.invalidate(ctx, in.ProjectID); err != nil {
		return nil, err
	}
	return deleted, nil
}

// findChild looks a non-reserved child up by name, then by id when idOrName is a UUID.
func findChild(ctx context.Context, st Stores, envID, parentID uuid.UUID, idOrName string) (*models.Folder, error) {
	folder, err := st.Folders.FindChildByName(ctx, envID, parentID, idOrName, false)
	if err != nil || folder != nil {
		return folder, err
	}
	id, parseErr := uuid.Parse(idOrName)
	if parseErr != nil {
		return nil, nil
	}
	return st.Folders.FindChildByID(ctx, envID, parentID, id)
}

func assertSubtreeDeleteAllowed(ability Ability, environment string, subtree []Located) error {
	for _, f := range subtree {
		if !ability.DeniedByRule(ActionDelete, environment, f.Path) {
			continue
		}
		return errutil.PermissionBoundary(
			"Deleting the folder '%s' requires permission to delete folders in it and in every folder below it in environment with slug '%s'. Your access on '%s' does not allow deleting folders. Ask someone who can delete folders there to delete it.",
			subtree[0].Path, environment, f.Path,
		).WithDetails(map[string]any{"missingPermissions": []map[string]any{{
			"action": string(ActionDelete), "subject": "secret-folders",
			"conditions": map[string]any{"environment": environment, "secretPath": f.Path},
		}}})
	}
	return nil
}
