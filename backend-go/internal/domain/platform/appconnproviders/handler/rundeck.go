package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type rundeckProject struct {
	Name string `json:"name"`
}

type rundeckProjectsRes struct {
	Projects []rundeckProject `json:"projects"`
}

func (h *Handler) registerRundeck(r *route.Router) {
	lookup(r, "/{connectionId}/projects", "listRundeckProjects", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*rundeckProjectsRes, error) {
			projects, err := h.lookups.ListRundeckProjects(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := rundeckProjectsRes{Projects: make([]rundeckProject, 0, len(projects))}
			for _, project := range projects {
				res.Projects = append(res.Projects, rundeckProject{Name: project.Name})
			}
			return &res, nil
		})
}
