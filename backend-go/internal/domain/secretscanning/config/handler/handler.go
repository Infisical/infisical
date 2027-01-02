// Package handler exposes a project's Secret Scanning config over HTTP.
// Spec: backend/src/ee/routes/v2/secret-scanning-v2-routers/secret-scanning-v2-router.ts (/configs).
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/config/service"
	instancemodels "github.com/infisical/api/internal/domain/secretscanning/instance/models"
	"github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
}

func New(svc *service.Service, audit AuditLog) *Handler { return &Handler{svc: svc, audit: audit} }

type (
	getReq struct {
		ProjectID *string `query:"projectId" doc:"The ID of the project to get the Secret Scanning Config of."`
	}
	configView struct {
		Content   *string    `json:"content"`
		ProjectID string     `json:"projectId"`
		UpdatedAt *time.Time `json:"updatedAt"`
	}
	getRes struct {
		Config configView `json:"config"`
	}

	updateReq struct {
		ProjectID *string `query:"projectId" doc:"The ID of the project to update the Secret Scanning Config of."`
		Body      struct {
			Content nullableString `json:"content" doc:"The contents of the Secret Scanning Configuration file."`
		}
	}
	config struct {
		ID        uuid.UUID `json:"id"`
		ProjectID string    `json:"projectId"`
		Content   *string   `json:"content"`
		CreatedAt time.Time `json:"createdAt"`
		UpdatedAt time.Time `json:"updatedAt"`
	}
	updateRes struct {
		Config config `json:"config"`
	}
)

// nullableString is a body field that must be present but may be null (z.string().nullable()).
type nullableString struct {
	present bool
	value   *string
}

func (n *nullableString) UnmarshalJSON(b []byte) error {
	n.present = true
	return json.Unmarshal(b, &n.value)
}

func projectRef(ctx context.Context, actor *auth.Identity, explicit *string) service.ProjectRef {
	ref := service.ProjectRef{}
	if explicit != nil {
		ref.Explicit = *explicit
	}
	if cookie, err := route.Request(ctx).Cookie(instancemodels.ActiveProjectCookieName(actor.OrgID.String())); err == nil {
		ref.Cookie = cookie.Value
	}
	return ref
}

// Register mounts the routes under /api/v2/secret-scanning.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[getReq, getRes]{
		Method:      http.MethodGet,
		Path:        "/configs",
		OperationID: "getSecretScanningConfig",
		Tags:        []string{"Secret Scanning"},
		Description: "Get the Secret Scanning Config for the specified project.",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *getReq) (*getRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, found, err := h.svc.Get(ctx, actor, projectRef(ctx, actor, req.ProjectID))
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: auditlog.Event{Type: auditlog.EventTypeSecretScanningConfigGet}})
			view := configView{ProjectID: projectID}
			if found != nil {
				view.Content, view.UpdatedAt = found.Content, &found.UpdatedAt
			}
			return &getRes{Config: view}, nil
		},
	})

	route.Register(r, route.Route[updateReq, updateRes]{
		Method:      http.MethodPatch,
		Path:        "/configs",
		OperationID: "updateSecretScanningConfig",
		Tags:        []string{"Secret Scanning"},
		Description: "Update the specified Secret Scanning Configuration.",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *updateReq) error {
			if !req.Body.Content.present {
				return errutil.Invalid("Required", "content")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *updateReq) (*updateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			saved, err := h.svc.Upsert(ctx, actor, projectRef(ctx, actor, req.ProjectID), req.Body.Content.value)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: saved.ProjectID, Event: auditlog.Event{
				Type: auditlog.EventTypeSecretScanningConfigUpdate, Metadata: map[string]any{"content": req.Body.Content.value},
			}})
			return &updateRes{Config: config{
				ID: saved.ID, ProjectID: saved.ProjectID, Content: saved.Content, CreatedAt: saved.CreatedAt, UpdatedAt: saved.UpdatedAt,
			}}, nil
		},
	})
}
