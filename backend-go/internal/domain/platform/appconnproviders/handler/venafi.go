package handler

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type venafiIssuingTemplatesReq struct {
	ConnectionID  string `path:"connectionId" validate:"uuid"`
	ApplicationID string `query:"applicationId" validate:"uuid"`
}

func venafiResources(resources []service.VenafiResource) *[]idName {
	res := make([]idName, 0, len(resources))
	for _, resource := range resources {
		res = append(res, idName{ID: resource.ID, Name: resource.Name})
	}
	return &res
}

func (h *Handler) registerVenafi(r *route.Router) {
	lookup(r, "/{connectionId}/venafi-applications", "listVenafiApplications", machineAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]idName, error) {
			applications, err := h.lookups.ListVenafiApplications(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			return venafiResources(applications), nil
		})

	lookup(r, "/{connectionId}/venafi-issuing-templates", "listVenafiIssuingTemplates", machineAuth(),
		func(ctx context.Context, actor *auth.Identity, req *venafiIssuingTemplatesReq) (*[]idName, error) {
			templates, err := h.lookups.ListVenafiIssuingTemplates(ctx, actor, connectionID(req.ConnectionID), req.ApplicationID)
			if err != nil {
				return nil, err
			}
			return venafiResources(templates), nil
		})
}
