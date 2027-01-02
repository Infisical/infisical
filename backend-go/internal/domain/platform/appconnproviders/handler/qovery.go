package handler

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type qoveryProjectsReq struct {
	ConnectionID   string `path:"connectionId" validate:"uuid"`
	OrganizationID string `path:"organizationId" validate:"uuid"`
}

type qoveryEnvironmentsReq struct {
	ConnectionID string `path:"connectionId" validate:"uuid"`
	ProjectID    string `path:"projectId"`
}

func qoveryItems(resources []service.QoveryResource) *[]idName {
	res := make([]idName, 0, len(resources))
	for _, resource := range resources {
		res = append(res, idName{ID: resource.ID, Name: resource.Name})
	}
	return &res
}

func (h *Handler) registerQovery(r *route.Router) {
	lookup(r, "/{connectionId}/organizations", "listQoveryOrganizations", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]idName, error) {
			organizations, err := h.lookups.ListQoveryOrganizations(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			return qoveryItems(organizations), nil
		})

	lookup(r, "/{connectionId}/organizations/{organizationId}/projects", "listQoveryProjects", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *qoveryProjectsReq) (*[]idName, error) {
			projects, err := h.lookups.ListQoveryProjects(ctx, actor, connectionID(req.ConnectionID), req.OrganizationID)
			if err != nil {
				return nil, err
			}
			return qoveryItems(projects), nil
		})

	lookup(r, "/{connectionId}/projects/{projectId}/environments", "listQoveryEnvironments", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *qoveryEnvironmentsReq) (*[]idName, error) {
			environments, err := h.lookups.ListQoveryEnvironments(ctx, actor, connectionID(req.ConnectionID), req.ProjectID)
			if err != nil {
				return nil, err
			}
			return qoveryItems(environments), nil
		})
}
