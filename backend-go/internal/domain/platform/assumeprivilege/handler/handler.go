// Package handler exposes assume-privilege sessions over HTTP.
// Spec: backend/src/ee/routes/v1/assume-privilege-router.ts.
package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/infisical/api/internal/domain/platform/assumeprivilege/models"
	"github.com/infisical/api/internal/domain/platform/assumeprivilege/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	CreateAuditLog(ctx context.Context, dto *auditlog.CreateAuditLogDTO) error
}

type Handler struct {
	svc          *service.Service
	auditLog     AuditLog
	httpsEnabled bool
}

func New(svc *service.Service, auditLog AuditLog, httpsEnabled bool) *Handler {
	return &Handler{svc: svc, auditLog: auditLog, httpsEnabled: httpsEnabled}
}

type (
	assumeReq struct {
		ProjectID string `path:"projectId"`
		Body      struct {
			ActorType string `json:"actorType" validate:"required,oneof=user identity" enum:"user,identity"`
			ActorID   string `json:"actorId" validate:"required"`
		}
	}
	exitReq struct {
		ProjectID string `path:"projectId"`
	}
	messageRes struct {
		Message string `json:"message"`
	}
)

// Register mounts the routes; the caller supplies the /api/v1/projects prefix.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[assumeReq, messageRes]{
		Method: http.MethodPost, Path: "/{projectId}/assume-privileges",
		OperationID: "assumeProjectPrivileges", RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *assumeReq) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if actor.AuthMode != auth.AuthModeJWT {
				return nil, errutil.BadRequest("Invalid auth mode")
			}
			result, err := h.svc.AssumeProjectPrivileges(ctx, actor, service.AssumeInput{
				TargetActorType: auth.ActorType(req.Body.ActorType),
				TargetActorID:   req.Body.ActorID,
				ProjectID:       req.ProjectID,
			})
			if err != nil {
				return nil, err
			}
			http.SetCookie(route.ResponseWriter(ctx), h.cookie(result.AssumePrivilegesToken, int(models.SessionDuration.Seconds()), time.Time{}))

			err = h.record(ctx, actor, req.ProjectID, auditlog.EventTypeProjectAssumePrivilegeSessionStart, auditlog.ProjectAssumePrivilegesEventMetadata{
				ProjectID:       req.ProjectID,
				RequesterID:     actor.ActorID.String(),
				RequesterEmail:  actor.Username,
				TargetActorType: req.Body.ActorType,
				TargetActorID:   req.Body.ActorID,
				Duration:        models.AuditDuration,
			})
			if err != nil {
				return nil, err
			}
			return &messageRes{Message: "Successfully assumed role"}, nil
		},
	})

	route.Register(r, route.Route[exitReq, messageRes]{
		Method: http.MethodDelete, Path: "/{projectId}/assume-privileges",
		OperationID: "deleteAssumedProjectPrivileges", RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *exitReq) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			assumed := auth.AssumedPrivilegeFromContext(ctx)
			if actor.AuthMode != auth.AuthModeJWT || assumed == nil {
				return nil, errutil.BadRequest("Invalid auth mode")
			}
			http.SetCookie(route.ResponseWriter(ctx), h.cookie("", 0, time.Unix(0, 0).UTC()))

			err = h.record(ctx, actor, req.ProjectID, auditlog.EventTypeProjectAssumePrivilegeSessionEnd, auditlog.ProjectAssumePrivilegesExitEventMetadata{
				ProjectID:       req.ProjectID,
				RequesterID:     actor.ActorID.String(),
				RequesterEmail:  actor.Username,
				TargetActorType: string(assumed.ActorType),
				TargetActorID:   assumed.ActorID.String(),
			})
			if err != nil {
				return nil, err
			}
			return &messageRes{Message: "Successfully exited assumed role"}, nil
		},
	})
}

func (h *Handler) cookie(value string, maxAge int, expires time.Time) *http.Cookie {
	return &http.Cookie{
		Name: models.CookieName, Value: value, Path: "/api",
		HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: h.httpsEnabled,
		MaxAge: maxAge, Expires: expires,
	}
}

// record writes an org-level audit event: the TS route passes orgId and no projectId.
func (h *Handler) record(ctx context.Context, actor *auth.Identity, projectID string, eventType auditlog.EventType, metadata any) error {
	auditActor, err := auditlog.ActorFromIdentity(actor)
	if err != nil {
		return errutil.InternalServer("Failed to create audit log").WithErrf("assumeprivilege.record(projectId=%s): %w", projectID, err)
	}
	orgID := actor.OrgID
	err = h.auditLog.CreateAuditLog(ctx, &auditlog.CreateAuditLogDTO{
		Event: auditlog.Event{Type: eventType, Metadata: metadata}, Actor: auditActor, OrgID: &orgID,
		IPAddress: actor.IPAddress, UserAgent: actor.UserAgent, UserAgentType: actor.UserAgentType,
	})
	if err != nil {
		return errutil.InternalServer("Failed to create audit log").WithErrf("assumeprivilege.record(projectId=%s): %w", projectID, err)
	}
	return nil
}
