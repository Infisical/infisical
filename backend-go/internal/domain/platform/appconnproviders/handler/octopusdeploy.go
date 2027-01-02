package handler

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type octopusDeploySpace struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Slug      string `json:"slug"`
	IsDefault bool   `json:"isDefault"`
}

type octopusDeployProjectsReq struct {
	ConnectionID string `path:"connectionId" validate:"uuid"`
	SpaceID      string `query:"spaceId" validate:"required"`
}

type octopusDeployProject struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type octopusDeployScopeValuesReq struct {
	ConnectionID string `path:"connectionId" validate:"uuid"`
	SpaceID      string `query:"spaceId" validate:"required"`
	ProjectID    string `query:"projectId" validate:"required"`
}

type octopusDeployScopeValuesRes struct {
	Environments []idName `json:"environments"`
	Roles        []idName `json:"roles"`
	Machines     []idName `json:"machines"`
	Processes    []idName `json:"processes"`
	Actions      []idName `json:"actions"`
	Channels     []idName `json:"channels"`
}

func octopusDeployScope(values []service.OctopusDeployScopeValue) []idName {
	res := make([]idName, 0, len(values))
	for _, value := range values {
		res = append(res, idName{ID: value.ID, Name: value.Name})
	}
	return res
}

func (h *Handler) registerOctopusDeploy(r *route.Router) {
	lookup(r, "/{connectionId}/spaces", "listOctopusDeploySpaces", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]octopusDeploySpace, error) {
			spaces, err := h.lookups.ListOctopusDeploySpaces(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := make([]octopusDeploySpace, 0, len(spaces))
			for _, space := range spaces {
				res = append(res, octopusDeploySpace(space))
			}
			return &res, nil
		})

	lookup(r, "/{connectionId}/projects", "listOctopusDeployProjects", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *octopusDeployProjectsReq) (*[]octopusDeployProject, error) {
			projects, err := h.lookups.ListOctopusDeployProjects(ctx, actor, connectionID(req.ConnectionID), req.SpaceID)
			if err != nil {
				return nil, err
			}
			res := make([]octopusDeployProject, 0, len(projects))
			for _, project := range projects {
				res = append(res, octopusDeployProject(project))
			}
			return &res, nil
		})

	lookup(r, "/{connectionId}/scope-values", "getOctopusDeployScopeValues", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *octopusDeployScopeValuesReq) (*octopusDeployScopeValuesRes, error) {
			values, err := h.lookups.OctopusDeployScopeValues(ctx, actor, connectionID(req.ConnectionID), req.SpaceID, req.ProjectID)
			if err != nil {
				return nil, err
			}
			if values == nil {
				return nil, errutil.BadRequest("Unable to get Octopus Deploy scope values")
			}
			return &octopusDeployScopeValuesRes{
				Environments: octopusDeployScope(values.Environments),
				Roles:        octopusDeployScope(values.Roles),
				Machines:     octopusDeployScope(values.Machines),
				Processes:    octopusDeployScope(values.Processes),
				Actions:      octopusDeployScope(values.Actions),
				Channels:     octopusDeployScope(values.Channels),
			}, nil
		})
}
