package handler

import (
	"context"
	"net/http"
	"strings"

	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const auditRetentionMessage = "Successfully updated project's audit logs retention period"

type auditRetentionBody struct {
	AuditLogsRetentionDays *int `json:"auditLogsRetentionDays" validate:"required,min=0,max=36500"`
}

type auditRetentionReq struct {
	ProjectID string `path:"projectId"`
	Body      auditRetentionBody
}

type auditRetentionRes struct {
	Message string  `json:"message"`
	Project project `json:"project"`
}

type workspaceAuditRetentionReq struct {
	Slug string `path:"workspaceSlug"`
	Body auditRetentionBody
}

type workspaceAuditRetentionRes struct {
	Message   string  `json:"message"`
	Workspace project `json:"workspace"`
}

func (h *Handler) registerAuditRetention(r *route.Router) {
	route.Register(r, route.Route[auditRetentionReq, auditRetentionRes]{
		Method: http.MethodPut, Path: "/{projectId}/audit-logs-retention", OperationID: "updateProjectAuditLogsRetention",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *auditRetentionReq) (*auditRetentionRes, error) {
			p, err := h.updateAuditRetention(ctx, strings.TrimSpace(req.ProjectID), *req.Body.AuditLogsRetentionDays, false)
			if err != nil {
				return nil, err
			}
			return &auditRetentionRes{Message: auditRetentionMessage, Project: p}, nil
		},
	})
}

func (h *Handler) registerWorkspaceAuditRetention(r *route.Router) {
	route.Register(r, route.Route[workspaceAuditRetentionReq, workspaceAuditRetentionRes]{
		Method: http.MethodPut, Path: "/{workspaceSlug}/audit-logs-retention",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *workspaceAuditRetentionReq) (*workspaceAuditRetentionRes, error) {
			p, err := h.updateAuditRetention(ctx, strings.TrimSpace(req.Slug), *req.Body.AuditLogsRetentionDays, true)
			if err != nil {
				return nil, err
			}
			return &workspaceAuditRetentionRes{Message: auditRetentionMessage, Workspace: p}, nil
		},
	})
}

func (h *Handler) updateAuditRetention(ctx context.Context, ref string, days int, bySlug bool) (project, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return project{}, err
	}
	id := ref
	if bySlug {
		if id, err = h.svc.ProjectIDBySlug(ctx, actor, ref); err != nil {
			return project{}, err
		}
	}
	p, err := h.svc.UpdateAuditLogsRetention(ctx, actor, id, days)
	if err != nil {
		return project{}, err
	}
	h.record(ctx, actor, p.ID(), auditlog.EventTypeUpdateAuditLogSettings, map[string]any{"scope": "project", "auditLogsRetentionDays": days})
	return toProject(p), nil
}
