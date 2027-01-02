package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type ListInput struct {
	ProjectID   string
	Environment string
	Path        string
	Recursive   bool
	// LastSecretModified keeps only folders whose secrets changed at or after it.
	LastSecretModified *time.Time
}

// Listed is a folder in a listing; RelativePath is set for recursive listings.
type Listed struct {
	Folder       *models.Folder
	RelativePath *string
}

// List returns the folders under Path: its children, or every folder below it when Recursive.
// Any project member may list folders.
func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) ([]Listed, error) {
	if _, err := s.deps.Permission.ProjectAbility(ctx, actor, in.ProjectID); err != nil {
		return nil, err
	}
	env, err := s.deps.Environments.FindBySlug(ctx, in.ProjectID, in.Environment)
	if err != nil {
		return nil, err
	}
	if env == nil {
		return nil, errutil.NotFound("Environment with slug '%s' not found", in.Environment)
	}
	parent, tree, err := resolve(ctx, s.deps.Folders, env.ID, in.Path)
	if err != nil {
		return nil, err
	}
	out := []Listed{}
	if parent == nil {
		return out, nil
	}
	keep := func(f *models.Folder) bool {
		return in.LastSecretModified == nil || f.ModifiedSince(*in.LastSecretModified)
	}
	if in.Recursive {
		for _, l := range tree.Subtree(parent.ID(), false) {
			if l.Folder.ID() == parent.ID() || !keep(l.Folder) {
				continue
			}
			relative := l.Path
			out = append(out, Listed{Folder: l.Folder, RelativePath: &relative})
		}
		return out, nil
	}
	children, err := s.deps.Folders.ListChildren(ctx, env.ID, parent.ID(), false)
	if err != nil {
		return nil, err
	}
	for _, f := range children {
		if keep(f) {
			out = append(out, Listed{Folder: f})
		}
	}
	return out, nil
}

// Detail is a folder with its environment and absolute path.
type Detail struct {
	Folder      *models.Folder
	Environment Environment
	Path        string
}

// Get returns a folder by id. Any member of the folder's project may read it.
func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*Detail, error) {
	folder, err := s.deps.Folders.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	var env *Environment
	if folder != nil {
		if env, err = s.deps.Environments.FindByID(ctx, folder.EnvID()); err != nil {
			return nil, err
		}
	}
	if folder == nil || env == nil {
		return nil, errutil.NotFound("Folder with ID '%s' not found", id)
	}
	if _, err := s.deps.Permission.ProjectAbility(ctx, actor, env.ProjectID); err != nil {
		return nil, err
	}
	all, err := s.deps.Folders.ListByEnv(ctx, env.ID)
	if err != nil {
		return nil, err
	}
	path, err := models.NewTree(all).Path(folder.ID())
	if err != nil {
		return nil, errutil.NotFound("Folder with ID '%s' in project with ID '%s' not found", id, env.ProjectID)
	}
	return &Detail{Folder: folder, Environment: *env, Path: path}, nil
}
