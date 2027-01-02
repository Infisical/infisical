// Package handler declares the certificate cleanup configuration routes.
package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/infisical/api/internal/domain/certificates/certificatecleanup/models"
	"github.com/infisical/api/internal/domain/certificates/certificatecleanup/service"
	cmihandler "github.com/infisical/api/internal/domain/certificates/certmanagerinstance/handler"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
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

type Config struct {
	ProjectID                string     `json:"projectId"`
	IsEnabled                bool       `json:"isEnabled"`
	PostExpiryRetentionDays  int        `json:"postExpiryRetentionDays"`
	SkipCertsWithActiveSyncs bool       `json:"skipCertsWithActiveSyncs"`
	LastRunStatus            *string    `json:"lastRunStatus"`
	LastRunAt                *time.Time `json:"lastRunAt"`
	LastRunCertsDeleted      int        `json:"lastRunCertsDeleted"`
	LastRunMessage           *string    `json:"lastRunMessage"`
	CreatedAt                time.Time  `json:"createdAt"`
	UpdatedAt                time.Time  `json:"updatedAt"`
}

func configOf(c *models.Config) *Config {
	if c == nil {
		return nil
	}
	r := c.Record()
	return &Config{
		ProjectID: r.ProjectID, IsEnabled: r.IsEnabled, PostExpiryRetentionDays: r.PostExpiryRetentionDays,
		SkipCertsWithActiveSyncs: r.SkipCertsWithActiveSyncs, LastRunStatus: r.LastRunStatus, LastRunAt: r.LastRunAt,
		LastRunCertsDeleted: r.LastRunCertsDeleted, LastRunMessage: r.LastRunMessage, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
}

type getReq struct {
	ProjectID *string `query:"projectId" hidden:"true"`
}

type getRes struct {
	Config *Config `json:"config"`
}

type updateReq struct {
	Body struct {
		ProjectID                *string `json:"projectId" hidden:"true"`
		IsEnabled                *bool   `json:"isEnabled" doc:"Enable cleanup"`
		PostExpiryRetentionDays  *int    `json:"postExpiryRetentionDays" validate:"omitempty,min=1,max=30" doc:"Days after expiration before deletion"`
		SkipCertsWithActiveSyncs *bool   `json:"skipCertsWithActiveSyncs" doc:"Skip certificates with active syncs"`
	}
}

type updateRes struct {
	Config Config `json:"config"`
}

type updateMetadata struct {
	ProjectID                string `json:"projectId"`
	IsEnabled                bool   `json:"isEnabled"`
	PostExpiryRetentionDays  int    `json:"postExpiryRetentionDays"`
	SkipCertsWithActiveSyncs bool   `json:"skipCertsWithActiveSyncs"`
}

var (
	tags      = []string{"PKI Certificates"}
	authModes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
)

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[getReq, getRes]{
		Method: http.MethodGet, Path: "/certificate-cleanup", OperationID: "getCertificateCleanupConfig",
		Description: "Get the certificate cleanup configuration",
		Tags:        tags, RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *getReq) (*getRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := cmihandler.ActiveProject(ctx, h.projects, actor, deref(req.ProjectID))
			if err != nil {
				return nil, err
			}
			c, err := h.svc.Get(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			return &getRes{Config: configOf(c)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, updateRes]{
		Method: http.MethodPut, Path: "/certificate-cleanup", OperationID: "updateCertificateCleanupConfig",
		Description: "Create or update the certificate cleanup configuration",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *updateReq) (*updateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := cmihandler.ActiveProject(ctx, h.projects, actor, deref(req.Body.ProjectID))
			if err != nil {
				return nil, err
			}
			c, err := h.svc.Update(ctx, actor, projectID, models.Settings{
				IsEnabled: req.Body.IsEnabled, PostExpiryRetentionDays: req.Body.PostExpiryRetentionDays,
				SkipCertsWithActiveSyncs: req.Body.SkipCertsWithActiveSyncs,
			})
			if err != nil {
				return nil, err
			}
			r := c.Record()
			if err := h.audit.Record(ctx, actor, projectID, auditlog.Event{
				Type: auditlog.EventTypeUpdateCertificateCleanupConfig,
				Metadata: updateMetadata{
					ProjectID: projectID, IsEnabled: r.IsEnabled, PostExpiryRetentionDays: r.PostExpiryRetentionDays,
					SkipCertsWithActiveSyncs: r.SkipCertsWithActiveSyncs,
				},
			}); err != nil {
				return nil, err
			}
			return &updateRes{Config: *configOf(c)}, nil
		},
	})
}
