package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type laravelForgeOrganization struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type laravelForgeServersReq struct {
	ConnectionID     string `path:"connectionId" validate:"uuid"`
	OrganizationSlug string `query:"organizationSlug" validate:"required"`
}

type laravelForgeSitesReq struct {
	ConnectionID     string `path:"connectionId" validate:"uuid"`
	OrganizationSlug string `query:"organizationSlug" validate:"required"`
	ServerID         string `query:"serverId" validate:"required"`
}

func laravelForgeIDNames(resources []service.LaravelForgeResource) *[]idName {
	res := make([]idName, 0, len(resources))
	for _, resource := range resources {
		res = append(res, idName{ID: resource.ID, Name: resource.Name})
	}
	return &res
}

func (h *Handler) registerLaravelForge(r *route.Router) {
	route.Register(r, route.Route[connectionReq, []laravelForgeOrganization]{
		Method:      http.MethodGet,
		Path:        "/{connectionId}/organizations",
		OperationID: "listLaravelForgeOrganizations",
		RateLimit:   route.ReadLimit,
		Auth:        sessionAuth(),
		Handler: func(ctx context.Context, req *connectionReq) (*[]laravelForgeOrganization, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			organizations, err := h.lookups.ListLaravelForgeOrganizations(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := make([]laravelForgeOrganization, 0, len(organizations))
			for _, org := range organizations {
				res = append(res, laravelForgeOrganization{ID: org.ID, Name: org.Name, Slug: org.Slug})
			}
			return &res, nil
		},
	})

	route.Register(r, route.Route[laravelForgeServersReq, []idName]{
		Method:      http.MethodGet,
		Path:        "/{connectionId}/servers",
		OperationID: "listLaravelForgeServers",
		RateLimit:   route.ReadLimit,
		Auth:        sessionAuth(),
		Handler: func(ctx context.Context, req *laravelForgeServersReq) (*[]idName, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			servers, err := h.lookups.ListLaravelForgeServers(ctx, actor, connectionID(req.ConnectionID), req.OrganizationSlug)
			if err != nil {
				return nil, err
			}
			return laravelForgeIDNames(servers), nil
		},
	})

	route.Register(r, route.Route[laravelForgeSitesReq, []idName]{
		Method:      http.MethodGet,
		Path:        "/{connectionId}/sites",
		OperationID: "listLaravelForgeSites",
		RateLimit:   route.ReadLimit,
		Auth:        sessionAuth(),
		Handler: func(ctx context.Context, req *laravelForgeSitesReq) (*[]idName, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			sites, err := h.lookups.ListLaravelForgeSites(ctx, actor, connectionID(req.ConnectionID), req.OrganizationSlug, req.ServerID)
			if err != nil {
				return nil, err
			}
			return laravelForgeIDNames(sites), nil
		},
	})
}
