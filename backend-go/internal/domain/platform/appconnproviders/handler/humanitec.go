package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type humanitecEnv struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type humanitecApp struct {
	ID   string         `json:"id"`
	Name string         `json:"name"`
	Envs []humanitecEnv `json:"envs"`
}

type humanitecOrg struct {
	ID   string         `json:"id"`
	Name string         `json:"name"`
	Apps []humanitecApp `json:"apps"`
}

func (h *Handler) registerHumanitec(r *route.Router) {
	route.Register(r, route.Route[connectionReq, []humanitecOrg]{
		Method:      http.MethodGet,
		Path:        "/{connectionId}/organizations",
		OperationID: "listHumanitecOrganizations",
		RateLimit:   route.ReadLimit,
		Auth:        sessionAuth(),
		Handler: func(ctx context.Context, req *connectionReq) (*[]humanitecOrg, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			orgs, err := h.lookups.ListHumanitecOrganizations(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := make([]humanitecOrg, 0, len(orgs))
			for _, org := range orgs {
				apps := make([]humanitecApp, 0, len(org.Apps))
				for _, app := range org.Apps {
					envs := make([]humanitecEnv, 0, len(app.Envs))
					for _, env := range app.Envs {
						envs = append(envs, humanitecEnv{ID: env.ID, Name: env.Name})
					}
					apps = append(apps, humanitecApp{ID: app.ID, Name: app.Name, Envs: envs})
				}
				res = append(res, humanitecOrg{ID: org.ID, Name: org.Name, Apps: apps})
			}
			return &res, nil
		},
	})
}
