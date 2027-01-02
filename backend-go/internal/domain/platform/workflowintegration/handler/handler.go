// Package handler exposes an organization's chat app installs over HTTP.
// Spec: backend/src/domains/platform/workflow-integrations/ce/router.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

// WorkflowIntegration fields are part of the public API; keep each one.
type WorkflowIntegration struct {
	ID          string  `json:"id"`
	Description *string `json:"description"`
	Slug        string  `json:"slug"`
	Integration string  `json:"integration"`
	Status      string  `json:"status"`
}

type listReq struct{}

func toResponse(integration *models.WorkflowIntegration) WorkflowIntegration {
	return WorkflowIntegration{
		ID: integration.ID(), Description: integration.Description(), Slug: integration.Slug(),
		Integration: string(integration.Provider()), Status: string(integration.Status()),
	}
}

// Register mounts the routes; the caller supplies the /api/v1/workflow-integrations prefix.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[listReq, []WorkflowIntegration]{
		Method: http.MethodGet, Path: "/",
		OperationID: "listWorkflowIntegrations", RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, _ *listReq) (*[]WorkflowIntegration, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			integrations, err := h.svc.ListByOrg(ctx, actor)
			if err != nil {
				return nil, err
			}
			out := make([]WorkflowIntegration, 0, len(integrations))
			for _, integration := range integrations {
				out = append(out, toResponse(integration))
			}
			return &out, nil
		},
	})
}
