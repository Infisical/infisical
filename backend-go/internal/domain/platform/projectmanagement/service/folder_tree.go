package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
)

// maxFolderDepth matches MAX_FOLDER_DEPTH in the TS secret-folder fns; deeper folders are left out
// of the tree.
const maxFolderDepth = 20

type TreeEnvironment struct {
	ID                  string
	Name                string
	Slug                string
	Position            int
	ProjectID           string
	CreatedAt           time.Time
	UpdatedAt           time.Time
	DeleteAfter         *time.Time
	SoftDeletedAt       *time.Time
	DeletedByUserID     *uuid.UUID
	DeletedByIdentityID *uuid.UUID
	Folders             []TreeFolder
}

type TreeFolder struct {
	ID                 string
	Name               string
	Version            *int
	CreatedAt          time.Time
	UpdatedAt          time.Time
	EnvID              string
	ParentID           *string
	IsReserved         *bool
	Description        *string
	LastSecretModified *time.Time
	Path               string
}

type FolderTree interface {
	// ListEnvironments lists the project's live environments, only the one with envSlug when it is set.
	ListEnvironments(ctx context.Context, projectID string, envSlug *string) ([]TreeEnvironment, error)
	// ListFolders lists the non-reserved folders of the environments, without Path.
	ListFolders(ctx context.Context, envIDs []string) ([]TreeFolder, error)
}

// EnvironmentFolderTree returns every environment of the project keyed by slug, each with its folders
// and their absolute paths. Any project member may read it.
func (s *Service) EnvironmentFolderTree(ctx context.Context, actor *auth.Identity, projectID string, envSlug *string) (map[string]TreeEnvironment, error) {
	if _, _, err := s.identityProjectAbility(ctx, actor, projectID, true); err != nil {
		return nil, err
	}
	envs, err := s.deps.FolderTree.ListEnvironments(ctx, projectID, envSlug)
	if err != nil {
		return nil, err
	}
	envIDs := make([]string, 0, len(envs))
	for _, e := range envs {
		envIDs = append(envIDs, e.ID)
	}
	folders, err := s.deps.FolderTree.ListFolders(ctx, envIDs)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]TreeFolder, len(folders))
	for _, f := range folders {
		byID[f.ID] = f
	}

	tree := make(map[string]TreeEnvironment, len(envs))
	for _, e := range envs {
		e.Folders = []TreeFolder{}
		for _, f := range folders {
			if f.EnvID != e.ID {
				continue
			}
			path, ok := folderPath(f, byID, 0)
			if !ok {
				continue
			}
			f.Path = path
			e.Folders = append(e.Folders, f)
		}
		tree[e.Slug] = e
	}
	return tree, nil
}

// folderPath mirrors buildFolderPath: the root is "/", an orphan is "/<name>", and a chain deeper than
// maxFolderDepth has no path.
func folderPath(f TreeFolder, byID map[string]TreeFolder, depth int) (string, bool) {
	if depth > maxFolderDepth {
		return "", false
	}
	if f.ParentID == nil {
		if depth == 0 {
			return "/", true
		}
		return "", true
	}
	parent, ok := byID[*f.ParentID]
	if !ok {
		return "/" + f.Name, true
	}
	parentPath, ok := folderPath(parent, byID, depth+1)
	if !ok {
		return "", false
	}
	return parentPath + "/" + f.Name, true
}
