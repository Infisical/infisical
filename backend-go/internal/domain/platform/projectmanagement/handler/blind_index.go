package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type blindIndexReq struct {
	ProjectID string `path:"projectId"`
}

type blindIndexStatusRes struct {
	Status  string  `json:"status" enum:"waiting,active,completed,failed,delayed,paused,unknown"`
	Message *string `json:"message,omitempty"`
}

func (h *Handler) registerBlindIndex(r *route.Router) {
	route.Register(r, route.Route[blindIndexReq, blindIndexEnableRes]{
		Method:      http.MethodPost,
		Path:        "/{projectId}/secret-blind-index",
		OperationID: "enableProjectSecretBlindIndex",
		Description: "Enable secret blind indexing for duplicate detection",
		Tags:        []string{"Projects"},
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *blindIndexReq) (*blindIndexEnableRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.svc.EnableSecretBlindIndex(ctx, actor, strings.TrimSpace(req.ProjectID)); err != nil {
				return nil, err
			}
			return &blindIndexEnableRes{Message: "Successfully enabled secret blind indexing"}, nil
		},
	})

	route.Register(r, route.Route[blindIndexReq, blindIndexStatusRes]{
		Method:      http.MethodGet,
		Path:        "/{projectId}/secret-blind-index/status",
		OperationID: "getProjectSecretBlindIndexStatus",
		Description: "Get secret blind index migration status",
		Tags:        []string{"Projects"},
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *blindIndexReq) (*blindIndexStatusRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			st, err := h.svc.SecretBlindIndexStatus(ctx, actor, strings.TrimSpace(req.ProjectID))
			if err != nil {
				return nil, err
			}
			return &blindIndexStatusRes{Status: st.Status, Message: st.Message}, nil
		},
	})
}

type blindIndexEnableRes struct {
	Message string `json:"message"`
}
