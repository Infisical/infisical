// Package handler exposes a project's allowed apps under Agent Vault settings.
// Spec: backend/src/ee/routes/v1/agent-vault-routers/agent-vault-settings-router.ts.
package handler

import (
	"context"
	"net/http"
	"sort"

	avhandler "github.com/infisical/api/internal/domain/agentvault/agentvault/handler"
	"github.com/infisical/api/internal/domain/agentvault/allowedapps/models"
	"github.com/infisical/api/internal/domain/agentvault/allowedapps/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

type Handler struct {
	svc      *service.Service
	projects avhandler.ProjectResolver
	audit    AuditLog
}

func New(svc *service.Service, projects avhandler.ProjectResolver, auditLog AuditLog) *Handler {
	return &Handler{svc: svc, projects: projects, audit: auditLog}
}

var tags = []string{"Agent Vault Settings"}

type (
	appRes struct {
		Key     string `json:"key"`
		Name    string `json:"name"`
		Allowed bool   `json:"allowed"`
	}
	allowedAppsRes struct {
		Apps           []appRes `json:"apps"`
		AllowOtherApps bool     `json:"allowOtherApps"`
	}
	res struct {
		AllowedApps allowedAppsRes `json:"allowedApps"`
	}

	getReq struct {
		ProjectID *string `query:"projectId"`
	}
	updateReq struct {
		ProjectID *string `query:"projectId"`
		Body      struct {
			Apps           *map[string]bool `json:"apps"`
			AllowOtherApps *bool            `json:"allowOtherApps"`
		}
		patch models.Patch
	}
)

func toRes(r models.Resolved) *res {
	apps := make([]appRes, len(r.Apps))
	for i, s := range r.Apps {
		apps[i] = appRes{Key: string(s.App), Name: s.App.Name(), Allowed: s.Allowed}
	}
	return &res{AllowedApps: allowedAppsRes{Apps: apps, AllowOtherApps: r.AllowOtherApps}}
}

func knownAppOptions() []string {
	options := make([]string, len(models.KnownApps))
	for i, app := range models.KnownApps {
		options[i] = string(app)
	}
	return options
}

func validateGet(_ context.Context, req *getReq) error {
	return errutil.Issues(avhandler.CheckProjectID(req.ProjectID, "projectId")...)
}

func validateUpdate(_ context.Context, req *updateReq) error {
	issues := avhandler.CheckProjectID(req.ProjectID, "projectId")
	b := req.Body
	if b.Apps != nil {
		keys := make([]string, 0, len(*b.Apps))
		for key := range *b.Apps {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		req.patch.Apps = map[models.KnownApp]bool{}
		for _, key := range keys {
			app := models.KnownApp(key)
			if !app.Valid() {
				issues = append(issues, errutil.InvalidEnum(knownAppOptions(), key, "apps", key))
				continue
			}
			req.patch.Apps[app] = (*b.Apps)[key]
		}
		if len(*b.Apps) == 0 {
			issues = append(issues, errutil.Custom("Name at least one app to change, or leave out apps", "apps"))
		}
	}
	req.patch.AllowOtherApps = b.AllowOtherApps
	if len(issues) == 0 && b.Apps == nil && b.AllowOtherApps == nil {
		issues = append(issues, errutil.Custom("Send apps, allowOtherApps or both"))
	}
	return errutil.Issues(issues...)
}

func changedApps(apps map[models.KnownApp]bool) map[string]*bool {
	if len(apps) == 0 {
		return nil
	}
	out := make(map[string]*bool, len(apps))
	for app, allowed := range apps {
		value := allowed
		out[string(app)] = &value
	}
	return out
}

func (h *Handler) Register(r *route.Router) {
	userOrIdentity := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[getReq, res]{
		Method: http.MethodGet, Path: "/allowed-apps", OperationID: "getAgentVaultAllowedApps", Tags: tags,
		Description: "Gets which apps members can connect to the project through its MCP gateways",
		RateLimit:   route.ReadLimit, Auth: userOrIdentity, Validate: validateGet,
		Handler: func(ctx context.Context, req *getReq) (*res, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := avhandler.RequestedProjectID(ctx, h.projects, actor, req.ProjectID, avhandler.FromQuery)
			if err != nil {
				return nil, err
			}
			resolved, err := h.svc.Get(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			return toRes(resolved), nil
		},
	})

	route.Register(r, route.Route[updateReq, res]{
		Method: http.MethodPatch, Path: "/allowed-apps", OperationID: "updateAgentVaultAllowedApps", Tags: tags,
		Description: "Updates which apps members can connect to the project through its MCP gateways. Blocking an app disconnects its existing connections.",
		RateLimit:   route.WriteLimit, Auth: userOrIdentity, Validate: validateUpdate,
		Handler: func(ctx context.Context, req *updateReq) (*res, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := avhandler.RequestedProjectID(ctx, h.projects, actor, req.ProjectID, avhandler.FromQuery)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.Update(ctx, actor, projectID, req.patch)
			if err != nil {
				return nil, err
			}
			// A save that flips nothing can still disconnect an app a pod on the previous release let sign in.
			if !result.Changes.Empty() || result.Disconnected > 0 {
				h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{
					Type: audit.EventTypeAgentVaultAllowedAppsUpdate,
					Metadata: audit.AgentVaultAllowedAppsUpdateEventMetadata{
						Apps: changedApps(result.Changes.Apps), AllowOtherApps: result.Changes.AllowOtherApps,
						DisconnectedAppSessionCount: result.Disconnected,
					},
				}})
			}
			return toRes(result.Allowed), nil
		},
	})
}
