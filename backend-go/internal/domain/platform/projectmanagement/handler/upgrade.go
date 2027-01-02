package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type upgradeStatusReq struct {
	ProjectID string `path:"projectId"`
}

type upgradeStatusRes struct {
	Status *string `json:"status"`
}

type upgradeReq struct {
	ProjectID string `path:"projectId"`
	Body      struct {
		UserPrivateKey *string `json:"userPrivateKey" validate:"required"`
	}
}

func (h *Handler) registerUpgrade(r *route.Router) {
	route.Register(r, route.Route[upgradeReq, route.Empty]{
		Method:      http.MethodPost,
		Path:        "/{projectId}/upgrade",
		OperationID: "upgradeProject",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *upgradeReq) (*route.Empty, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return nil, h.svc.UpgradeProject(ctx, actor, strings.TrimSpace(req.ProjectID))
		},
	})

	route.Register(r, route.Route[upgradeStatusReq, upgradeStatusRes]{
		Method:      http.MethodGet,
		Path:        "/{projectId}/upgrade/status",
		OperationID: "getProjectUpgradeStatus",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *upgradeStatusReq) (*upgradeStatusRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			status, err := h.svc.GetUpgradeStatus(ctx, actor, strings.TrimSpace(req.ProjectID))
			if err != nil {
				return nil, err
			}
			return &upgradeStatusRes{Status: status}, nil
		},
	})
}
