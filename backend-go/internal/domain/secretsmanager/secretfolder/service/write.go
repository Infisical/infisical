package service

import (
	"context"
	"fmt"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type CreateInput struct {
	ProjectID   string
	Environment string
	Name        string
	Path        string
	Description *string
}

// Located is a folder with its absolute path.
type Located struct {
	Folder *models.Folder
	Path   string
}

// Create adds the folder under Path, creating any missing folders along the way.
func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*Located, error) {
	if _, err := s.assert(ctx, actor, in.ProjectID, ActionCreate, in.Environment, in.Path); err != nil {
		return nil, err
	}
	env, err := s.deps.Environments.FindBySlug(ctx, in.ProjectID, in.Environment)
	if err != nil {
		return nil, err
	}
	if env == nil {
		return nil, errutil.NotFound("Environment with slug '%s' in project with ID '%s' not found", in.Environment, in.ProjectID)
	}
	if err := models.CheckDepth(in.Path, in.Name); err != nil {
		return nil, err
	}
	capacity, err := s.deps.Limits.FolderCapacity(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	commitActor, err := s.deps.Actors.CommitActor(ctx, actor)
	if err != nil {
		return nil, err
	}

	var result *Located
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := st.Folders.LockEnvironmentCreation(ctx, env.ID); err != nil {
			return err
		}
		pathWithFolder := models.JoinPath(in.Path, in.Name)
		segments, err := models.ParseSecretPath(pathWithFolder)
		if err != nil {
			return err
		}
		all, err := st.Folders.ListByEnv(ctx, env.ID)
		if err != nil {
			return err
		}
		tree := models.NewTree(all)
		closest := tree.Closest(segments)
		if closest == nil {
			return errutil.NotFound("Parent folder for path '%s' not found", pathWithFolder)
		}
		closestPath, err := tree.Path(closest.ID())
		if err != nil {
			return err
		}
		if closestPath == pathWithFolder {
			return errutil.BadRequest("Folder with name '%s' already exists in path '%s'", in.Name, in.Path)
		}

		missing := models.Segments(in.Path)[len(models.Segments(closestPath)):]
		if err := assertCapacity(ctx, st.Folders, capacity, env, in.Environment, len(missing)+1); err != nil {
			return err
		}
		var events []FolderModified
		parentID := closest.ID()
		if len(missing) > 0 {
			var changes []models.Change
			segmentPath := closestPath
			for _, name := range missing {
				segmentPath = models.JoinPath(segmentPath, name)
				created, versionID, err := createFolder(ctx, st.Folders, models.NewInput{Name: name, EnvID: env.ID, ParentID: parentID})
				if err != nil {
					return err
				}
				parentID = created.ID()
				changes = append(changes, models.Change{Type: models.ChangeAdd, FolderVersionID: versionID})
				events = append(events, FolderModified{FolderID: created.ID(), ProjectID: in.ProjectID, Environment: in.Environment, SecretPath: segmentPath, Type: ModificationCreated})
			}
			if err := commit(ctx, st.Folders, commitActor, "Folder created", parentID, env.ID, changes); err != nil {
				return err
			}
		}

		created, versionID, err := createFolder(ctx, st.Folders, models.NewInput{Name: in.Name, EnvID: env.ID, ParentID: parentID, Description: in.Description})
		if err != nil {
			return err
		}
		if err := commit(ctx, st.Folders, commitActor, "Folder created", closest.ID(), env.ID,
			[]models.Change{{Type: models.ChangeAdd, FolderVersionID: versionID}}); err != nil {
			return err
		}
		folderPath := models.JoinPath(in.Path, in.Name)
		events = append(events, FolderModified{FolderID: created.ID(), ProjectID: in.ProjectID, Environment: in.Environment, SecretPath: folderPath, Type: ModificationCreated})
		if err := s.deps.Events.FoldersModified(ctx, tx, events); err != nil {
			return err
		}
		result = &Located{Folder: created, Path: folderPath}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := s.invalidate(ctx, in.ProjectID); err != nil {
		return nil, err
	}
	return result, nil
}

func createFolder(ctx context.Context, folders store.Store, in models.NewInput) (*models.Folder, uuid.UUID, error) {
	folder, err := models.New(in)
	if err != nil {
		return nil, uuid.Nil, err
	}
	created, err := folders.Create(ctx, folder)
	if err != nil {
		return nil, uuid.Nil, err
	}
	versionID, err := folders.CreateVersion(ctx, created)
	if err != nil {
		return nil, uuid.Nil, err
	}
	return created, versionID, nil
}

func assertCapacity(ctx context.Context, folders store.Store, capacity Capacity, env *Environment, environment string, adding int) error {
	used, err := folders.CountByEnv(ctx, env.ID)
	if err != nil {
		return err
	}
	return capacity.AssertWithin(used, adding, func(max int) string {
		if adding > 1 {
			return fmt.Sprintf("Creating %d folders would take environment '%s' past the maximum of %d folders. Delete folders you no longer use before creating more.", adding, environment, max)
		}
		return fmt.Sprintf("Environment '%s' already has the maximum of %d folders. Delete folders you no longer use before creating another.", environment, max)
	})
}

type UpdateInput struct {
	ProjectID   string
	Environment string
	Path        string
	// IDOrName is the folder id; older CLIs send the folder name instead.
	IDOrName string
	Name     string
	// Description nil keeps the current description.
	Description *string
}

// Updated is a folder after an update, with its name before it.
type Updated struct {
	Folder  *models.Folder
	OldName string
	Path    string
}

// Update renames the folder and sets its description.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (*Updated, error) {
	ability, err := s.assert(ctx, actor, in.ProjectID, ActionEdit, in.Environment, in.Path)
	if err != nil {
		return nil, err
	}
	env, err := s.deps.Environments.FindBySlug(ctx, in.ProjectID, in.Environment)
	if err != nil {
		return nil, err
	}
	var parent *models.Folder
	if env != nil {
		if parent, _, err = resolve(ctx, s.deps.Folders, env.ID, in.Path); err != nil {
			return nil, err
		}
	}
	if parent == nil {
		return nil, errutil.NotFound("Folder with path '%s' in environment with slug '%s' not found", in.Path, in.Environment).WithName("UpdateFolder")
	}
	var folder *models.Folder
	if id, parseErr := uuid.Parse(in.IDOrName); parseErr == nil {
		folder, err = s.deps.Folders.FindChildByID(ctx, env.ID, parent.ID(), id)
	} else {
		folder, err = s.deps.Folders.FindChildByName(ctx, env.ID, parent.ID(), in.IDOrName, true)
	}
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.NotFound("Folder with ID '%s' not found", in.IDOrName).WithName("UpdateFolder")
	}
	oldName := folder.Name()
	rename := in.Name != oldName
	if rename {
		existing, err := s.deps.Folders.FindChildByName(ctx, env.ID, parent.ID(), in.Name, true)
		if err != nil {
			return nil, err
		}
		if existing != nil {
			return nil, errutil.BadRequest("Folder with specified name already exists").WithName("UpdateFolder")
		}
	}
	commitActor, err := s.deps.Actors.CommitActor(ctx, actor)
	if err != nil {
		return nil, err
	}

	var result *Updated
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		all, err := st.Folders.ListByEnv(ctx, env.ID)
		if err != nil {
			return err
		}
		tree := models.NewTree(all)
		oldPath, err := tree.Path(folder.ID())
		if err != nil {
			return errutil.NotFound("Failed to retrieve path for folder with ID '%s'", folder.ID())
		}
		if rename {
			if err := assertRenameAllowed(ctx, st, ability, tree, folder.ID()); err != nil {
				return err
			}
		}
		folder.Rename(in.Name)
		if in.Description != nil {
			folder.Describe(in.Description)
		}
		saved, err := st.Folders.Save(ctx, folder)
		if err != nil {
			return err
		}
		if saved == nil {
			return errutil.NotFound("Failed to update folder with ID '%s'", in.IDOrName).WithName("UpdateFolder")
		}
		versionID, err := st.Folders.CreateVersion(ctx, saved)
		if err != nil {
			return err
		}
		if err := commit(ctx, st.Folders, commitActor, "Folder updated", parent.ID(), env.ID,
			[]models.Change{{Type: models.ChangeAdd, FolderVersionID: versionID, IsUpdate: true}}); err != nil {
			return err
		}
		newPath := models.JoinPath(oldPath[:strings.LastIndex(oldPath, "/")+1], saved.Name())
		if newPath != oldPath {
			if err := s.deps.Events.FoldersModified(ctx, tx, []FolderModified{{
				FolderID: saved.ID(), ProjectID: in.ProjectID, Environment: env.Slug, SecretPath: newPath, Type: ModificationUpdated, PreviousSecretPath: oldPath,
			}}); err != nil {
				return err
			}
		}
		result = &Updated{Folder: saved, OldName: oldName, Path: newPath}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := s.invalidate(ctx, in.ProjectID); err != nil {
		return nil, err
	}
	return result, nil
}

// assertRenameAllowed locks the folder's subtree and refuses renaming it while a change request
// is open on any folder in it.
func assertRenameAllowed(ctx context.Context, st Stores, ability Ability, tree *models.Tree, folderID uuid.UUID) error {
	subtree, err := subtreePaths(tree, folderID)
	if err != nil {
		return err
	}
	if err := st.Folders.LockForUpdate(ctx, ids(subtree)); err != nil {
		return err
	}
	return assertNoOpenChangeRequests(ctx, st, ability, subtree, "rename")
}

func subtreePaths(tree *models.Tree, folderID uuid.UUID) ([]Located, error) {
	base, err := tree.Path(folderID)
	if err != nil {
		return nil, err
	}
	var out []Located
	for _, l := range tree.Subtree(folderID, false) {
		out = append(out, Located{Folder: l.Folder, Path: models.JoinPath(base, l.Path)})
	}
	return out, nil
}

func ids(folders []Located) []uuid.UUID {
	out := make([]uuid.UUID, 0, len(folders))
	for _, f := range folders {
		out = append(out, f.Folder.ID())
	}
	return out
}

func assertNoOpenChangeRequests(ctx context.Context, st Stores, ability Ability, folders []Located, action string) error {
	open, err := st.Guards.FolderIDsWithOpenChangeRequests(ctx, ids(folders))
	if err != nil || len(open) == 0 {
		return err
	}
	if !ability.CanReadChangeRequests() {
		name := "RenameFolderProtectedByPolicy"
		if action == "delete" {
			name = "DeleteFolderProtectedByPolicy"
		}
		return errutil.BadRequest("You cannot %s the selected folder because it contains resources that are protected by a change policy. Contact a project admin and try again.", action).WithName(name)
	}
	blocked := map[uuid.UUID]bool{}
	for _, id := range open {
		blocked[id] = true
	}
	var paths []string
	for _, f := range folders {
		if blocked[f.Folder.ID()] {
			paths = append(paths, `"`+f.Path+`"`)
		}
	}
	return errutil.BadRequest("You cannot %s the selected folder because it has open change requests at folder path %s. Merge or close the change requests and try again.", action, strings.Join(paths, ", "))
}
