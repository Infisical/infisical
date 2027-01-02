package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type salesforceOAuthApp struct {
	Identifier    string `json:"identifier"`
	DeveloperName string `json:"developerName"`
}

type salesforceOAuthAppsRes struct {
	Apps []salesforceOAuthApp `json:"apps"`
}

func (h *Handler) registerSalesforce(r *route.Router) {
	lookup(r, "/{connectionId}/oauth-apps", "listSalesforceOauthApps", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*salesforceOAuthAppsRes, error) {
			apps, err := h.lookups.ListSalesforceOAuthApps(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := salesforceOAuthAppsRes{Apps: make([]salesforceOAuthApp, 0, len(apps))}
			for _, app := range apps {
				res.Apps = append(res.Apps, salesforceOAuthApp(app))
			}
			return &res, nil
		})
}
