// Package handler declares the Certificate Manager access routes under /api/v1/cert-manager/access.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certmanageraccess/service"
	cmihandler "github.com/infisical/api/internal/domain/certificates/certmanagerinstance/handler"
	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, projectID string, event auditlog.Event) error
}

type Handler struct {
	svc      *service.Service
	projects cmihandler.Resolver
	audit    AuditLog
}

func New(svc *service.Service, projects cmihandler.Resolver, audit AuditLog) *Handler {
	return &Handler{svc: svc, projects: projects, audit: audit}
}

type roleSummary struct {
	ID          uuid.UUID `json:"id"`
	Name        string    `json:"name"`
	Description *string   `json:"description"`
	Slug        string    `json:"slug"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

func summarize(r pmservice.ListedRole) roleSummary {
	return roleSummary{ID: r.ID, Name: r.Name, Description: r.Description, Slug: r.Slug, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
}

type rolePermission struct {
	Subject    string         `json:"subject,omitempty"`
	Action     []string       `json:"action"`
	Conditions map[string]any `json:"conditions,omitempty"`
	Inverted   bool           `json:"inverted,omitempty"`
}

type roleWithPermissions struct {
	roleSummary
	Permissions []rolePermission `json:"permissions"`
}

type roleRes struct {
	Role roleWithPermissions `json:"role"`
}

type listRolesRes struct {
	Roles []roleSummary `json:"roles"`
}

type slugReq struct {
	Slug string `path:"roleSlug" validate:"required"`
}

type roleIDReq struct {
	RoleID string `path:"roleId" validate:"uuid"`
}

func withPermissions(r pmservice.ListedRole) (*roleRes, error) {
	var rules []casl.Rule
	if err := json.Unmarshal(r.Permissions, &rules); err != nil {
		return nil, err
	}
	out := &roleRes{Role: roleWithPermissions{roleSummary: summarize(r), Permissions: make([]rolePermission, 0, len(rules))}}
	for _, rule := range rules {
		var subject string
		if len(rule.Subject) != 0 {
			subject = rule.Subject[0]
		}
		out.Role.Permissions = append(out.Role.Permissions, rolePermission{Subject: subject, Action: []string(rule.Action), Conditions: rule.Conditions, Inverted: rule.Inverted})
	}
	return out, nil
}

// project resolves the Certificate Manager project the way the TS preValidation hook does: an explicit
// projectId query parameter, then the active-project cookie, then the organization's instance.
func (h *Handler) project(ctx context.Context) (*auth.Identity, string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, "", err
	}
	projectID, err := cmihandler.ActiveProject(ctx, h.projects, actor, route.Request(ctx).URL.Query().Get("projectId"))
	return actor, projectID, err
}

func (h *Handler) rejectCustomRole(ctx context.Context) error {
	if _, _, err := h.project(ctx); err != nil {
		return err
	}
	return h.svc.RejectCustomRole()
}

func (h *Handler) Register(r *route.Router) {
	h.registerMembers(r)
	readAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	writeAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[route.Empty, listRolesRes]{
		Method: http.MethodGet, Path: "/access/roles", OperationID: "listCertManagerRoles",
		RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, _ *route.Empty) (*listRolesRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			roles, err := h.svc.ListRoles(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, projectID, auditlog.Event{
				Type: auditlog.EventTypeListProjectRoles, Metadata: map[string]any{"projectId": projectID},
			}); err != nil {
				return nil, err
			}
			out := &listRolesRes{Roles: make([]roleSummary, 0, len(roles))}
			for _, role := range roles {
				out.Roles = append(out.Roles, summarize(role))
			}
			return out, nil
		},
	})

	route.Register(r, route.Route[slugReq, roleRes]{
		Method: http.MethodGet, Path: "/access/roles/slug/{roleSlug}", OperationID: "getCertManagerRoleBySlug",
		RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *slugReq) (*roleRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			slug := strings.TrimSpace(req.Slug)
			role, err := h.svc.RoleBySlug(ctx, actor, projectID, slug)
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, projectID, auditlog.Event{
				Type: auditlog.EventTypeGetProjectRole, Metadata: map[string]any{"projectId": projectID, "slug": slug},
			}); err != nil {
				return nil, err
			}
			return withPermissions(role)
		},
	})

	route.Register(r, route.Route[route.Empty, roleRes]{
		Method: http.MethodPost, Path: "/access/roles", OperationID: "createCertManagerRole",
		RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, _ *route.Empty) (*roleRes, error) {
			return nil, h.rejectCustomRole(ctx)
		},
	})
	route.Register(r, route.Route[roleIDReq, roleRes]{
		Method: http.MethodPatch, Path: "/access/roles/{roleId}", OperationID: "updateCertManagerRole",
		RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, _ *roleIDReq) (*roleRes, error) {
			return nil, h.rejectCustomRole(ctx)
		},
	})
	route.Register(r, route.Route[roleIDReq, roleRes]{
		Method: http.MethodDelete, Path: "/access/roles/{roleId}", OperationID: "deleteCertManagerRole",
		RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, _ *roleIDReq) (*roleRes, error) {
			return nil, h.rejectCustomRole(ctx)
		},
	})
}
