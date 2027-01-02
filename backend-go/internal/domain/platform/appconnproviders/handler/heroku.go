package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func (h *Handler) registerHeroku(r *route.Router) {
	route.Register(r, route.Route[connectionReq, []idName]{
		Method:      http.MethodGet,
		Path:        "/{connectionId}/apps",
		OperationID: "listHerokuApps",
		RateLimit:   route.ReadLimit,
		Auth:        sessionAuth(),
		Handler: func(ctx context.Context, req *connectionReq) (*[]idName, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			apps, err := h.lookups.ListHerokuApps(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := make([]idName, 0, len(apps))
			for _, app := range apps {
				res = append(res, idName{ID: app.ID, Name: app.Name})
			}
			return &res, nil
		},
	})
}
