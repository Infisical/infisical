package handler

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type railwayProject struct {
	Name         string   `json:"name"`
	ID           string   `json:"id"`
	Services     []nameID `json:"services"`
	Environments []nameID `json:"environments"`
}

type railwayProjectsRes struct {
	Projects []railwayProject `json:"projects"`
}

func railwayItems(resources []service.RailwayResource) []nameID {
	res := make([]nameID, 0, len(resources))
	for _, resource := range resources {
		res = append(res, nameID{Name: resource.Name, ID: resource.ID})
	}
	return res
}

func (h *Handler) registerRailway(r *route.Router) {
	lookup(r, "/{connectionId}/projects", "listRailwayProjects", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*railwayProjectsRes, error) {
			projects, err := h.lookups.ListRailwayProjects(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := railwayProjectsRes{Projects: make([]railwayProject, 0, len(projects))}
			for _, project := range projects {
				res.Projects = append(res.Projects, railwayProject{
					Name:         project.Name,
					ID:           project.ID,
					Services:     railwayItems(project.Services),
					Environments: railwayItems(project.Environments),
				})
			}
			return &res, nil
		})
}
