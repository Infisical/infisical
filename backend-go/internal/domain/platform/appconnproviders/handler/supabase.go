package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type supabaseProjectsRes struct {
	Projects []nameID `json:"projects"`
}

func (h *Handler) registerSupabase(r *route.Router) {
	lookup(r, "/{connectionId}/projects", "listSupabaseProjects", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*supabaseProjectsRes, error) {
			projects, err := h.lookups.ListSupabaseProjects(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := supabaseProjectsRes{Projects: make([]nameID, 0, len(projects))}
			for _, project := range projects {
				res.Projects = append(res.Projects, nameID{Name: project.Name, ID: project.ID})
			}
			return &res, nil
		})
}
