package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type oktaApp struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

type oktaAppsRes struct {
	Apps []oktaApp `json:"apps"`
}

func (h *Handler) registerOkta(r *route.Router) {
	lookup(r, "/{connectionId}/apps", "listOktaApps", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*oktaAppsRes, error) {
			apps, err := h.lookups.ListOktaApps(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := oktaAppsRes{Apps: make([]oktaApp, 0, len(apps))}
			for _, app := range apps {
				res.Apps = append(res.Apps, oktaApp{ID: app.ID, Label: app.Label})
			}
			return &res, nil
		})
}
