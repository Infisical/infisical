package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func (h *Handler) registerWindmill(r *route.Router) {
	lookup(r, "/{connectionId}/workspaces", "listWindmillWorkspaces", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]idName, error) {
			workspaces, err := h.lookups.ListWindmillWorkspaces(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := make([]idName, 0, len(workspaces))
			for _, workspace := range workspaces {
				res = append(res, idName{ID: workspace.ID, Name: workspace.Name})
			}
			return &res, nil
		})
}
