package handler

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func renderItems(resources []service.RenderResource) *[]idName {
	res := make([]idName, 0, len(resources))
	for _, resource := range resources {
		res = append(res, idName{ID: resource.ID, Name: resource.Name})
	}
	return &res
}

func (h *Handler) registerRender(r *route.Router) {
	lookup(r, "/{connectionId}/services", "listRenderServices", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]idName, error) {
			services, err := h.lookups.ListRenderServices(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			return renderItems(services), nil
		})

	lookup(r, "/{connectionId}/environment-groups", "listRenderEnvironmentGroups", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]idName, error) {
			groups, err := h.lookups.ListRenderEnvironmentGroups(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			return renderItems(groups), nil
		})
}
