package handler

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type northflankProjectsRes struct {
	Projects []nameID `json:"projects"`
}

type northflankSecretGroupsReq struct {
	ConnectionID string `path:"connectionId" validate:"uuid"`
	ProjectID    string `path:"projectId"`
}

type northflankSecretGroupsRes struct {
	SecretGroups []nameID `json:"secretGroups"`
}

func northflankItems(resources []service.NorthflankResource) []nameID {
	res := make([]nameID, 0, len(resources))
	for _, resource := range resources {
		res = append(res, nameID{Name: resource.Name, ID: resource.ID})
	}
	return res
}

func (h *Handler) registerNorthflank(r *route.Router) {
	lookup(r, "/{connectionId}/projects", "listNorthflankProjects", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*northflankProjectsRes, error) {
			projects, err := h.lookups.ListNorthflankProjects(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			return &northflankProjectsRes{Projects: northflankItems(projects)}, nil
		})

	lookup(r, "/{connectionId}/projects/{projectId}/secret-groups", "listNorthflankSecretGroups", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *northflankSecretGroupsReq) (*northflankSecretGroupsRes, error) {
			groups, err := h.lookups.ListNorthflankSecretGroups(ctx, actor, connectionID(req.ConnectionID), req.ProjectID)
			if err != nil {
				return nil, err
			}
			return &northflankSecretGroupsRes{SecretGroups: northflankItems(groups)}, nil
		})
}
