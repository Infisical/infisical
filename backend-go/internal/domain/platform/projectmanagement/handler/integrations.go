package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type integrationsReq struct {
	ProjectID string `path:"projectId" doc:"The ID of the project to list integrations for."`
}

type integrationEnvironment struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type integration struct {
	ID                  string                 `json:"id"`
	IsActive            bool                   `json:"isActive"`
	URL                 *string                `json:"url"`
	App                 *string                `json:"app"`
	AppID               *string                `json:"appId"`
	TargetEnvironment   *string                `json:"targetEnvironment"`
	TargetEnvironmentID *string                `json:"targetEnvironmentId"`
	TargetService       *string                `json:"targetService"`
	TargetServiceID     *string                `json:"targetServiceId"`
	Owner               *string                `json:"owner"`
	Path                *string                `json:"path"`
	Region              *string                `json:"region"`
	Scope               *string                `json:"scope"`
	Integration         string                 `json:"integration"`
	Metadata            json.RawMessage        `json:"metadata"`
	IntegrationAuthID   string                 `json:"integrationAuthId"`
	EnvID               string                 `json:"envId"`
	SecretPath          string                 `json:"secretPath"`
	CreatedAt           time.Time              `json:"createdAt"`
	UpdatedAt           time.Time              `json:"updatedAt"`
	LastUsed            *time.Time             `json:"lastUsed"`
	IsSynced            *bool                  `json:"isSynced"`
	SyncMessage         *string                `json:"syncMessage"`
	LastSyncJobID       *string                `json:"lastSyncJobId"`
	Environment         integrationEnvironment `json:"environment"`
}

type integrationsRes struct {
	Integrations []integration `json:"integrations"`
}

// integrationAuth is integrationAuthPubSchema.
type integrationAuth struct {
	ID          string          `json:"id"`
	ProjectID   string          `json:"projectId"`
	Integration string          `json:"integration"`
	TeamID      *string         `json:"teamId"`
	URL         *string         `json:"url"`
	Namespace   *string         `json:"namespace"`
	AccountID   *string         `json:"accountId"`
	Metadata    json.RawMessage `json:"metadata"`
	CreatedAt   time.Time       `json:"createdAt"`
	UpdatedAt   time.Time       `json:"updatedAt"`
}

type integrationAuthsRes struct {
	Authorizations []integrationAuth `json:"authorizations"`
}

type workspaceIntegrationsReq struct {
	WorkspaceID string `path:"workspaceId"`
}

func (h *Handler) registerIntegrations(r *route.Router) {
	route.Register(r, route.Route[integrationsReq, integrationsRes]{
		Method:      http.MethodGet,
		Path:        "/{projectId}/integrations",
		OperationID: "listProjectIntegrations",
		Description: "List integrations for a project.",
		Tags:        []string{"Integrations"},
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *integrationsReq) (*integrationsRes, error) {
			return h.listIntegrations(ctx, req.ProjectID)
		},
	})
	route.Register(r, route.Route[integrationsReq, integrationAuthsRes]{
		Method:      http.MethodGet,
		Path:        "/{projectId}/authorizations",
		OperationID: "listProjectIntegrationAuthorizations",
		Description: "List integration auth objects for a project.",
		Tags:        []string{"Integrations"},
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *integrationsReq) (*integrationAuthsRes, error) {
			return h.listIntegrationAuths(ctx, req.ProjectID)
		},
	})
}

func (h *Handler) registerWorkspaceIntegrations(r *route.Router) {
	route.Register(r, route.Route[workspaceIntegrationsReq, integrationsRes]{
		Method:      http.MethodGet,
		Path:        "/{workspaceId}/integrations",
		Description: "List integrations for a project.",
		Tags:        []string{"Integrations"},
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *workspaceIntegrationsReq) (*integrationsRes, error) {
			return h.listIntegrations(ctx, req.WorkspaceID)
		},
	})
	route.Register(r, route.Route[workspaceIntegrationsReq, integrationAuthsRes]{
		Method:      http.MethodGet,
		Path:        "/{workspaceId}/authorizations",
		Description: "List integration auth objects for a workspace.",
		Tags:        []string{"Integrations"},
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *workspaceIntegrationsReq) (*integrationAuthsRes, error) {
			return h.listIntegrationAuths(ctx, req.WorkspaceID)
		},
	})
}

func (h *Handler) listIntegrations(ctx context.Context, projectID string) (*integrationsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	list, err := h.svc.ListIntegrations(ctx, actor, strings.TrimSpace(projectID))
	if err != nil {
		return nil, err
	}
	res := &integrationsRes{Integrations: make([]integration, 0, len(list))}
	for _, i := range list {
		res.Integrations = append(res.Integrations, integration{
			ID: i.ID, IsActive: i.IsActive, URL: i.URL, App: i.App, AppID: i.AppID,
			TargetEnvironment: i.TargetEnvironment, TargetEnvironmentID: i.TargetEnvironmentID,
			TargetService: i.TargetService, TargetServiceID: i.TargetServiceID, Owner: i.Owner, Path: i.Path,
			Region: i.Region, Scope: i.Scope, Integration: i.Integration, Metadata: i.Metadata,
			IntegrationAuthID: i.IntegrationAuthID, EnvID: i.EnvID, SecretPath: i.SecretPath,
			CreatedAt: i.CreatedAt, UpdatedAt: i.UpdatedAt, LastUsed: i.LastUsed, IsSynced: i.IsSynced,
			SyncMessage: i.SyncMessage, LastSyncJobID: i.LastSyncJobID,
			Environment: integrationEnvironment{ID: i.EnvID, Name: i.EnvName, Slug: i.EnvSlug},
		})
	}
	return res, nil
}

func (h *Handler) listIntegrationAuths(ctx context.Context, projectID string) (*integrationAuthsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	list, err := h.svc.ListIntegrationAuths(ctx, actor, strings.TrimSpace(projectID))
	if err != nil {
		return nil, err
	}
	res := &integrationAuthsRes{Authorizations: make([]integrationAuth, 0, len(list))}
	for _, a := range list {
		res.Authorizations = append(res.Authorizations, integrationAuth(a))
	}
	return res, nil
}
