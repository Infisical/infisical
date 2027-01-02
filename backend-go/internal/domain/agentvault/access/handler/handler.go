// Package handler exposes an organization's Agent Vault access under settings.
// Spec: backend/src/ee/routes/v1/agent-vault-routers/agent-vault-settings-router.ts.
package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/infisical/api/internal/domain/agentvault/access/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type (
	freeUsageRes struct {
		Used     int       `json:"used"`
		Limit    int       `json:"limit"`
		ResetsAt time.Time `json:"resetsAt"`
	}
	accessRes struct {
		State     string        `json:"state"`
		Allowed   bool          `json:"allowed"`
		FreeUsage *freeUsageRes `json:"freeUsage"`
		Warn      bool          `json:"warn"`
	}
	res struct {
		Access accessRes `json:"access"`
	}
)

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, res]{
		Method: http.MethodGet, Path: "/access", OperationID: "getAgentVaultAccess", Tags: []string{"Agent Vault Settings"},
		Description: "Whether the organization can broker credentials, and its free usage this month",
		Hidden:      true, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, _ *route.Empty) (*res, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			access := h.svc.GetAccess(ctx, actor.OrgID.String())
			out := &res{Access: accessRes{State: string(access.State()), Allowed: access.Allowed(), Warn: access.Warn()}}
			if usage := access.FreeUsage(); usage != nil {
				out.Access.FreeUsage = &freeUsageRes{Used: usage.Used, Limit: usage.Limit, ResetsAt: usage.ResetsAt}
			}
			return out, nil
		},
	})
}
