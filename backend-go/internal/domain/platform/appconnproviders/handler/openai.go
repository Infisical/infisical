package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type openAIProjectsRes struct {
	Projects []idName `json:"projects"`
}

func (h *Handler) registerOpenAI(r *route.Router) {
	lookup(r, "/{connectionId}/projects", "listOpenAIConnectionProjects", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*openAIProjectsRes, error) {
			projects, err := h.lookups.ListOpenAIProjects(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := openAIProjectsRes{Projects: make([]idName, 0, len(projects))}
			for _, project := range projects {
				res.Projects = append(res.Projects, idName{ID: project.ID, Name: project.Name})
			}
			return &res, nil
		})
}
