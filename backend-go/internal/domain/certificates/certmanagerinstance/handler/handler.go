// Package handler exposes the Certificate Manager instance routes.
// Spec: backend/src/server/routes/v1/cert-manager-instance-router.ts, mounted at /api/v1/cert-manager.
package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AuditLog records an organization-level audit event.
type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, event auditlog.Event) error
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
}

func New(svc *service.Service, audit AuditLog) *Handler { return &Handler{svc: svc, audit: audit} }

// ActiveProjectCookiePrefix names the cookie, one per organization, holding the project the dashboard is on.
const ActiveProjectCookiePrefix = "infisical-cm-active-project-"

// Resolver picks the Certificate Manager project of a request; *service.Service implements it.
type Resolver interface {
	ResolveProject(ctx context.Context, actor *auth.Identity, explicitProjectID, cookieProjectID string) (string, error)
}

// ActiveProject ports the inject-cert-manager-project-id plugin for one request: explicit is the projectId the
// request names (query first, then body, then path), and the organization's active-project cookie is the fallback.
func ActiveProject(ctx context.Context, resolver Resolver, actor *auth.Identity, explicit string) (string, error) {
	fromCookie := ""
	if cookie, err := route.Request(ctx).Cookie(ActiveProjectCookiePrefix + actor.OrgID.String()); err == nil {
		fromCookie = cookie.Value
	}
	return resolver.ResolveProject(ctx, actor, explicit, fromCookie)
}

type projectSummary struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Slug      string    `json:"slug"`
	CreatedAt time.Time `json:"createdAt"`
}

type instanceStateRes struct {
	ActiveProjectID *string          `json:"activeProjectId"`
	Projects        []projectSummary `json:"projects"`
	IsMultiInstance bool             `json:"isMultiInstance"`
}

type legacyInstance struct {
	projectSummary
	CertificateCount int  `json:"certificateCount"`
	SyncCount        int  `json:"syncCount"`
	AlertCount       int  `json:"alertCount"`
	IsActive         bool `json:"isActive"`
}

type legacyInstancesRes struct {
	ActiveProjectID *string          `json:"activeProjectId"`
	Instances       []legacyInstance `json:"instances"`
}

type setActiveProjectReq struct {
	Body struct {
		ProjectID string `json:"projectId" validate:"required,uuid"`
	}
}

type setActiveProjectRes struct {
	ActiveProjectID         string  `json:"activeProjectId"`
	PreviousActiveProjectID *string `json:"previousActiveProjectId"`
	ProjectName             string  `json:"projectName"`
}

func (h *Handler) Register(r *route.Router) {
	authModes := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"Certificate Manager Instance"}

	route.Register(r, route.Route[route.Empty, instanceStateRes]{
		Method: http.MethodGet, Path: "/instance", Hidden: true,
		OperationID: "getCertManagerInstanceState", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Description: "Get the active Certificate Manager project and the list of legacy Certificate Manager projects in this organization.",
		Handler: func(ctx context.Context, _ *route.Empty) (*instanceStateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			state, err := h.svc.GetInstanceState(ctx, actor)
			if err != nil {
				return nil, err
			}
			res := &instanceStateRes{
				ActiveProjectID: state.ActiveProjectID(), IsMultiInstance: state.IsMultiInstance(),
				Projects: make([]projectSummary, len(state.Projects())),
			}
			for i, p := range state.Projects() {
				res.Projects[i] = projectSummary{ID: p.ID, Name: p.Name, Slug: p.Slug, CreatedAt: p.CreatedAt}
			}
			if err := h.audit.Record(ctx, actor, auditlog.Event{
				Type: auditlog.EventTypeGetCertManagerInstanceState,
				Metadata: auditlog.GetCertManagerInstanceStateEventMetadata{
					ActiveProjectID: res.ActiveProjectID, ProjectCount: len(res.Projects), IsMultiInstance: res.IsMultiInstance,
				},
			}); err != nil {
				return nil, err
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[route.Empty, legacyInstancesRes]{
		Method: http.MethodGet, Path: "/instance/legacy", Hidden: true,
		OperationID: "listCertManagerLegacyInstances", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Description: "List all Certificate Manager projects in the organization with their certificate, sync, and alert counts.",
		Handler: func(ctx context.Context, _ *route.Empty) (*legacyInstancesRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			legacy, err := h.svc.ListLegacyInstances(ctx, actor)
			if err != nil {
				return nil, err
			}
			instances := legacy.Instances
			res := &legacyInstancesRes{
				ActiveProjectID: instances.DefaultProjectID(),
				Instances:       make([]legacyInstance, len(instances.Projects())),
			}
			for i, p := range instances.Projects() {
				counts := legacy.Counts[p.ID]
				res.Instances[i] = legacyInstance{
					projectSummary:   projectSummary{ID: p.ID, Name: p.Name, Slug: p.Slug, CreatedAt: p.CreatedAt},
					CertificateCount: counts.Certificates, SyncCount: counts.Syncs, AlertCount: counts.Alerts,
					IsActive: instances.IsActive(p.ID),
				}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[setActiveProjectReq, setActiveProjectRes]{
		Method: http.MethodPost, Path: "/instance/active-project", Hidden: true,
		OperationID: "setCertManagerActiveProject", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Description: "Set the active Certificate Manager project for this organization. New API requests resolve to this project when no projectId is supplied.",
		Handler: func(ctx context.Context, req *setActiveProjectReq) (*setActiveProjectRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			change, err := h.svc.SetActiveProject(ctx, actor, req.Body.ProjectID)
			if err != nil {
				return nil, err
			}
			res := &setActiveProjectRes{
				ActiveProjectID: change.Project.ID, PreviousActiveProjectID: change.PreviousActiveProjectID,
				ProjectName: change.Project.Name,
			}
			if err := h.audit.Record(ctx, actor, auditlog.Event{
				Type: auditlog.EventTypeSetCertManagerActiveProject,
				Metadata: auditlog.SetCertManagerActiveProjectEventMetadata{
					ActiveProjectID: res.ActiveProjectID, PreviousActiveProjectID: res.PreviousActiveProjectID,
					ProjectName: res.ProjectName,
				},
			}); err != nil {
				return nil, err
			}
			return res, nil
		},
	})
}
