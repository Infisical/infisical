// Package handler exposes the organization's Secret Scanning project over HTTP.
// Spec: backend/src/ee/routes/v2/secret-scanning-v2-routers/secret-scanning-v2-router.ts (/project, /instance).
package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/infisical/api/internal/domain/secretscanning/instance/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	svc *service.Service
}

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type (
	projectRes struct {
		ProjectID string `json:"projectId" doc:"The ID of the organization's active Secret Scanning project."`
	}

	instanceProject struct {
		ID        string    `json:"id"`
		Name      string    `json:"name"`
		Slug      string    `json:"slug"`
		CreatedAt time.Time `json:"createdAt"`
	}
	instanceRes struct {
		ActiveProjectID *string           `json:"activeProjectId"`
		Projects        []instanceProject `json:"projects"`
		IsMultiInstance bool              `json:"isMultiInstance"`
	}
)

// Register mounts the routes under /api/v2/secret-scanning.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, projectRes]{
		Method:      http.MethodGet,
		Path:        "/project",
		OperationID: "getSecretScanningProject",
		Tags:        []string{"Secret Scanning"},
		Description: "Resolve the organization's active Secret Scanning project, creating it on first access.",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, _ *route.Empty) (*projectRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			id, err := h.svc.ResolveActiveProjectID(ctx, actor)
			if err != nil {
				return nil, err
			}
			return &projectRes{ProjectID: id}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, instanceRes]{
		Method:      http.MethodGet,
		Path:        "/instance",
		OperationID: "getSecretScanningInstanceState",
		Tags:        []string{"Secret Scanning"},
		Description: "Get the active Secret Scanning project and every Secret Scanning project in the organization.",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, _ *route.Empty) (*instanceRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			state, err := h.svc.InstanceState(ctx, actor)
			if err != nil {
				return nil, err
			}
			res := &instanceRes{ActiveProjectID: state.ActiveProjectID, IsMultiInstance: state.IsMultiInstance(), Projects: []instanceProject{}}
			for _, p := range state.Projects {
				res.Projects = append(res.Projects, instanceProject{ID: p.ID, Name: p.Name, Slug: p.Slug, CreatedAt: p.CreatedAt})
			}
			return res, nil
		},
	})
}
