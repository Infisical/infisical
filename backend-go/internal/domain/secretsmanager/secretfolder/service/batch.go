package service

import (
	"context"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Projects resolves the project a legacy request names by slug within the actor's organization.
type Projects interface {
	FindIDBySlug(ctx context.Context, orgID uuid.UUID, slug string) (string, error)
}

// BatchEntry is one folder of a batch update. IDOrName is the folder id; older CLIs send the name.
type BatchEntry struct {
	Environment string
	Path        string
	IDOrName    string
	Name        string
	// Description nil keeps the current description.
	Description *string
}

type UpdateManyInput struct {
	ProjectID   string
	ProjectSlug string
	Folders     []BatchEntry
}

// UpdatedMany lists each folder after and before the update, in request order.
type UpdatedMany struct {
	ProjectID  string
	NewFolders []*models.Folder
	OldFolders []*models.Folder
}

type batchTarget struct {
	entry  BatchEntry
	env    *Environment
	parent *models.Folder
	folder *models.Folder
	tree   *models.Tree
}

func (s *Service) projectIDFor(ctx context.Context, actor *auth.Identity, in UpdateManyInput) (string, error) {
	if in.ProjectID != "" {
		return in.ProjectID, nil
	}
	if in.ProjectSlug == "" {
		return "", errutil.BadRequest("Must provide either project slug or projectId")
	}
	id, err := s.deps.Projects.FindIDBySlug(ctx, actor.OrgID, in.ProjectSlug)
	if err != nil {
		return "", err
	}
	if id == "" {
		return "", errutil.NotFound("Project with slug '%s' not found", in.ProjectSlug)
	}
	return id, nil
}

// UpdateMany renames folders and sets their descriptions in one transaction.
func (s *Service) UpdateMany(ctx context.Context, actor *auth.Identity, in UpdateManyInput) (*UpdatedMany, error) {
	projectID, err := s.projectIDFor(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permission.ProjectAbility(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	for _, e := range in.Folders {
		if !ability.Can(ActionEdit, e.Environment, e.Path) {
			return nil, forbidden(ActionEdit)
		}
	}
	commitActor, err := s.deps.Actors.CommitActor(ctx, actor)
	if err != nil {
		return nil, err
	}

	result := &UpdatedMany{ProjectID: projectID}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		targets, err := s.resolveBatch(ctx, st, projectID, in.Folders)
		if err != nil {
			return err
		}
		if err := lockBatch(ctx, st, targets); err != nil {
			return err
		}
		var events []FolderModified
		for _, t := range targets {
			old := models.Restore(t.folder.Record())
			oldPath, err := t.tree.Path(t.folder.ID())
			if err != nil {
				return errutil.NotFound("Failed to retrieve path for folder with ID '%s'", t.folder.ID())
			}
			if t.entry.Name != old.Name() {
				existing, err := st.Folders.FindChildByName(ctx, t.env.ID, t.parent.ID(), t.entry.Name, true)
				if err != nil {
					return err
				}
				if existing != nil {
					return errutil.BadRequest("Folder with specified name already exists").WithName("Batch update folder")
				}
				subtree, err := subtreePaths(t.tree, t.folder.ID())
				if err != nil {
					return err
				}
				if err := assertNoOpenChangeRequests(ctx, st, ability, subtree, "rename"); err != nil {
					return err
				}
			}
			t.folder.Rename(t.entry.Name)
			if t.entry.Description != nil {
				t.folder.Describe(t.entry.Description)
			}
			saved, err := st.Folders.Save(ctx, t.folder)
			if err != nil {
				return err
			}
			if saved == nil {
				return errutil.NotFound("Failed to update folder with id '%s', not found", t.entry.IDOrName).WithName("UpdateManyFolders")
			}
			versionID, err := st.Folders.CreateVersion(ctx, saved)
			if err != nil {
				return err
			}
			if err := commit(ctx, st.Folders, commitActor, "Folder updated", t.parent.ID(), t.env.ID,
				[]models.Change{{Type: models.ChangeAdd, FolderVersionID: versionID, IsUpdate: true}}); err != nil {
				return err
			}
			if saved.Name() != old.Name() {
				events = append(events, FolderModified{
					FolderID: saved.ID(), ProjectID: projectID, Environment: t.entry.Environment, Type: ModificationUpdated,
					SecretPath: models.JoinPath(oldPath[:strings.LastIndex(oldPath, "/")+1], saved.Name()), PreviousSecretPath: oldPath,
				})
			}
			result.NewFolders = append(result.NewFolders, saved)
			result.OldFolders = append(result.OldFolders, old)
		}
		if len(events) == 0 {
			return nil
		}
		return s.deps.Events.FoldersModified(ctx, tx, events)
	})
	if err != nil {
		return nil, err
	}
	if err := s.invalidate(ctx, projectID); err != nil {
		return nil, err
	}
	return result, nil
}

func (s *Service) resolveBatch(ctx context.Context, st Stores, projectID string, entries []BatchEntry) ([]*batchTarget, error) {
	targets := make([]*batchTarget, 0, len(entries))
	for _, e := range entries {
		env, err := s.deps.Environments.FindBySlug(ctx, projectID, e.Environment)
		if err != nil {
			return nil, err
		}
		var parent *models.Folder
		var tree *models.Tree
		if env != nil {
			if parent, tree, err = resolve(ctx, st.Folders, env.ID, e.Path); err != nil {
				return nil, err
			}
		}
		if parent == nil {
			return nil, errutil.NotFound("Folder with path '%s' in environment with slug '%s' not found", e.Path, e.Environment).WithName("UpdateManyFolders")
		}
		var folder *models.Folder
		if id, parseErr := uuid.Parse(e.IDOrName); parseErr == nil {
			folder, err = st.Folders.FindChildByID(ctx, env.ID, parent.ID(), id)
		} else {
			folder, err = st.Folders.FindChildByName(ctx, env.ID, parent.ID(), e.IDOrName, true)
		}
		if err != nil {
			return nil, err
		}
		if folder == nil {
			return nil, errutil.NotFound("Folder with id '%s' in environment with slug '%s' not found", e.IDOrName, env.Slug).WithName("UpdateManyFolders")
		}
		targets = append(targets, &batchTarget{entry: e, env: env, parent: parent, folder: folder, tree: tree})
	}
	return targets, nil
}

// lockBatch locks every folder the batch can touch in one id-ordered statement, so two batches over the same
// folders queue behind each other instead of deadlocking on per-entry subtree locks.
func lockBatch(ctx context.Context, st Stores, targets []*batchTarget) error {
	seen := map[uuid.UUID]bool{}
	var lock []uuid.UUID
	add := func(id uuid.UUID) {
		if !seen[id] {
			seen[id] = true
			lock = append(lock, id)
		}
	}
	for _, t := range targets {
		add(t.folder.ID())
		if t.entry.Name == t.folder.Name() {
			continue
		}
		for _, f := range t.tree.Subtree(t.folder.ID(), false) {
			add(f.Folder.ID())
		}
	}
	return st.Folders.LockForUpdate(ctx, lock)
}
