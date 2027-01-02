package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type ListInput struct {
	ProjectID   string
	Environment string
	Path        string
	Search      string
	Limit       int
	Offset      int
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) ([]store.Listed, error) {
	if _, err := s.assert(ctx, actor, in.ProjectID, ActionRead, in.Environment, in.Path); err != nil {
		return nil, err
	}
	folder, err := s.folder(ctx, in.ProjectID, in.Environment, in.Path)
	if err != nil {
		return nil, err
	}
	listed, err := s.deps.Imports.List(ctx, store.ListFilter{FolderID: folder.ID, Search: in.Search, Limit: in.Limit, Offset: in.Offset})
	if err != nil {
		return nil, err
	}
	annotated, err := s.annotateCrossProject(ctx, actor.OrgID, in.ProjectID, listed)
	if err != nil {
		return nil, err
	}
	out := make([]store.Listed, len(annotated))
	for i, a := range annotated {
		out[i] = a.Listed
	}
	return out, nil
}

// Located is an import with the folder it lives in.
type Located struct {
	Detailed
	Folder Folder
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*Located, error) {
	imp, err := s.deps.Imports.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if imp == nil {
		return nil, errutil.NotFound("Secret import with ID '%s' not found", id)
	}
	folder, err := s.deps.Folders.FindByID(ctx, imp.FolderID())
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.NotFound("Secret import folder with ID '%s' not found", imp.FolderID())
	}
	projectID := folder.Environment.ProjectID
	if _, err := s.assert(ctx, actor, projectID, ActionRead, folder.Environment.Slug, folder.Path); err != nil {
		return nil, err
	}
	source, err := s.deps.Environments.FindByID(ctx, imp.ImportEnv())
	if err != nil {
		return nil, err
	}
	if source == nil {
		return nil, errutil.NotFound("The requested entity is not found")
	}
	return &Located{Detailed: Detailed{Import: imp, Source: *source}, Folder: *folder}, nil
}
