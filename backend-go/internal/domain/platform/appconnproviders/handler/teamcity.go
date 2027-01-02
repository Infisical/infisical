package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type teamCityBuildTypes struct {
	BuildType []idName `json:"buildType"`
}

type teamCityProject struct {
	ID         string             `json:"id"`
	Name       string             `json:"name"`
	BuildTypes teamCityBuildTypes `json:"buildTypes"`
}

func (h *Handler) registerTeamCity(r *route.Router) {
	lookup(r, "/{connectionId}/projects", "listTeamCityProjects", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]teamCityProject, error) {
			projects, err := h.lookups.ListTeamCityProjects(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := make([]teamCityProject, 0, len(projects))
			for _, project := range projects {
				item := teamCityProject{ID: project.ID, Name: project.Name}
				item.BuildTypes.BuildType = make([]idName, 0, len(project.BuildTypes.BuildType))
				for _, buildType := range project.BuildTypes.BuildType {
					item.BuildTypes.BuildType = append(item.BuildTypes.BuildType, idName{ID: buildType.ID, Name: buildType.Name})
				}
				res = append(res, item)
			}
			return &res, nil
		})
}
