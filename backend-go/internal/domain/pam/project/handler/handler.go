// Package handler exposes the org's PAM project ID.
// Spec: backend/src/ee/routes/v1/pam-routers/pam-project-router.ts.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/pam/project/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	svc *service.Service
}

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type projectRes struct {
	ProjectID string `json:"projectId"`
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, projectRes]{
		Method: http.MethodGet, Path: "/",
		OperationID: "getPamProject", Tags: []string{"PAM Folders"}, Hidden: true, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, _ *route.Empty) (*projectRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			id, err := h.svc.Resolve(ctx, actor.OrgID)
			if err != nil {
				return nil, err
			}
			return &projectRes{ProjectID: id}, nil
		},
	})
}
