// Package handler declares the ported /api/v1/secret-approval-requests routes.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type countReq struct {
	ProjectID string  `query:"projectId" validate:"required"`
	PolicyID  *string `query:"policyId"`
}

type counts struct {
	Open   int `json:"open"`
	Closed int `json:"closed"`
}

type countRes struct {
	Approvals counts `json:"approvals"`
}

// Register declares the routes relative to /api/v1/secret-approval-requests.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[countReq, countRes]{
		Method: http.MethodGet, Path: "/count", OperationID: "getSecretApprovalRequestCount",
		RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: h.count,
	})
}

func (h *Handler) count(ctx context.Context, req *countReq) (*countRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	c, err := h.svc.Count(ctx, actor, req.ProjectID, req.PolicyID)
	if err != nil {
		return nil, err
	}
	return &countRes{Approvals: counts{Open: c.Open, Closed: c.Closed}}, nil
}
