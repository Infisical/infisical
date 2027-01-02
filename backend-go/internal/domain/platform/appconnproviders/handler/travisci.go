package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type travisCIRepository struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type travisCIBranchesReq struct {
	ConnectionID string `path:"connectionId" validate:"uuid"`
	RepositoryID string `query:"repositoryId" validate:"required"`
}

type travisCIBranch struct {
	Name      string `json:"name"`
	IsDefault bool   `json:"isDefault"`
}

func (h *Handler) registerTravisCI(r *route.Router) {
	lookup(r, "/{connectionId}/repositories", "listTravisCIRepositories", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]travisCIRepository, error) {
			repositories, err := h.lookups.ListTravisCIRepositories(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := make([]travisCIRepository, 0, len(repositories))
			for _, repository := range repositories {
				res = append(res, travisCIRepository{ID: repository.ID, Name: repository.Name, Slug: repository.Slug})
			}
			return &res, nil
		})

	lookup(r, "/{connectionId}/branches", "listTravisCIBranches", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *travisCIBranchesReq) (*[]travisCIBranch, error) {
			branches, err := h.lookups.ListTravisCIBranches(ctx, actor, connectionID(req.ConnectionID), req.RepositoryID)
			if err != nil {
				return nil, err
			}
			res := make([]travisCIBranch, 0, len(branches))
			for _, branch := range branches {
				res = append(res, travisCIBranch{Name: branch.Name, IsDefault: branch.IsDefault})
			}
			return &res, nil
		})
}
