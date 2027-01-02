package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func (h *Handler) registerOna(r *route.Router) {
	lookup(r, "/{connectionId}/projects", "listOnaProjects", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]idName, error) {
			projects, err := h.lookups.ListOnaProjects(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := make([]idName, 0, len(projects))
			for _, project := range projects {
				res = append(res, idName{ID: project.ID, Name: project.Name})
			}
			return &res, nil
		})
}
