package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type openRouterWorkspace struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type openRouterWorkspacesRes struct {
	Workspaces []openRouterWorkspace `json:"workspaces"`
}

func (h *Handler) registerOpenRouter(r *route.Router) {
	lookup(r, "/{connectionId}/workspaces", "listOpenRouterConnectionWorkspaces", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*openRouterWorkspacesRes, error) {
			workspaces, err := h.lookups.ListOpenRouterWorkspaces(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := openRouterWorkspacesRes{Workspaces: make([]openRouterWorkspace, 0, len(workspaces))}
			for _, workspace := range workspaces {
				res.Workspaces = append(res.Workspaces, openRouterWorkspace{ID: workspace.ID, Name: workspace.Name, Slug: workspace.Slug})
			}
			return &res, nil
		})
}
