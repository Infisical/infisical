// Package handler declares the PKI alert routes: /api/v2/pki/alerts and its v1 twin
// /api/v1/cert-manager/alerts, which differ only in operation IDs, audit metadata and the list shape.
package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkialert/models"
	"github.com/infisical/api/internal/domain/certificates/pkialert/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type ActiveProject interface {
	Resolve(ctx context.Context, actor *auth.Identity, explicitProjectID, cookieProjectID string) (string, error)
}

type AuditEventType string

const (
	AuditGet    AuditEventType = "get-pki-alert"
	AuditDelete AuditEventType = "delete-pki-alert"
)

// AuditEvent is one PKI alert audit log entry. Application fields are recorded by the v1 routes only.
type AuditEvent struct {
	Type            AuditEventType
	ProjectID       string
	AlertID         uuid.UUID
	ApplicationID   *uuid.UUID
	ApplicationName *string
}

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, event AuditEvent) error
}

type Handler struct {
	svc      *service.Service
	projects ActiveProject
	audit    AuditLog
}

func New(svc *service.Service, projects ActiveProject, audit AuditLog) *Handler {
	return &Handler{svc: svc, projects: projects, audit: audit}
}

const activeProjectCookiePrefix = "infisical-cm-active-project-"

// activeProject runs on every route because the TS plugin resolves the Certificate Manager project, and
// rejects an invalid one, before any handler runs.
func (h *Handler) activeProject(ctx context.Context, explicit *string) (*auth.Identity, string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, "", err
	}
	named := ""
	if explicit != nil {
		named = *explicit
	}
	fromCookie := ""
	if cookie, err := route.Request(ctx).Cookie(activeProjectCookiePrefix + actor.OrgID.String()); err == nil {
		fromCookie = cookie.Value
	}
	projectID, err := h.projects.Resolve(ctx, actor, named, fromCookie)
	return actor, projectID, err
}

type version int

const (
	v1 version = 1
	v2 version = 2
)

func (v version) operationID(name string) string {
	if v == v1 {
		return name + "V1"
	}
	return name
}

// RegisterV2 mounts under /api/v2/pki/alerts.
func (h *Handler) RegisterV2(r *route.Router) { h.register(r, v2) }

// RegisterV1 mounts under /api/v1/cert-manager/alerts.
func (h *Handler) RegisterV1(r *route.Router) { h.register(r, v1) }

type alertRes struct {
	Alert alert `json:"alert"`
}

type alertIDReq struct {
	ProjectID *string `query:"projectId" validate:"omitempty,uuid" hidden:"true"`
	AlertID   string  `path:"alertId" validate:"uuid" doc:"Alert ID"`
}

type createReq struct {
	Body alertBody
}

type updateReq struct {
	AlertID string `path:"alertId" validate:"uuid" doc:"Alert ID"`
	Body    alertBody
}

type listReq struct {
	ProjectID     *string `query:"projectId" validate:"omitempty,uuid" hidden:"true"`
	ApplicationID *string `query:"applicationId" validate:"omitempty,uuid"`
	Search        *string `query:"search"`
	EventType     *string `query:"eventType" validate:"omitempty,oneof=expiration renewal issuance revocation" enum:"expiration,renewal,issuance,revocation"`
	Enabled       *string `query:"enabled"`
	Limit         int     `query:"limit" default:"20" validate:"min=1,max=100"`
	Offset        int     `query:"offset" default:"0" validate:"min=0"`
}

type listRes struct {
	Alerts []listedAlert `json:"alerts"`
	Total  int           `json:"total"`
}

type listResV1 struct {
	Alerts []listedAlertV1 `json:"alerts"`
	Total  int             `json:"total"`
}

type certificatesReq struct {
	ProjectID *string `query:"projectId" validate:"omitempty,uuid" hidden:"true"`
	AlertID   string  `path:"alertId" validate:"uuid" doc:"Alert ID"`
	Limit     int     `query:"limit" default:"20" validate:"min=1,max=100"`
	Offset    int     `query:"offset" default:"0" validate:"min=0"`
}

type certificatesRes struct {
	Certificates []certificate `json:"certificates"`
	Total        int           `json:"total"`
}

type previewReq struct {
	Body struct {
		ProjectID   *string      `json:"projectId" validate:"omitempty,uuid" hidden:"true"`
		Filters     []filterBody `json:"filters" validate:"required"`
		AlertBefore *string      `json:"alertBefore"`
		Limit       *int         `json:"limit"`
		Offset      *int         `json:"offset"`
	}
}

type testWebhookReq struct {
	Body struct {
		ProjectID     *string `json:"projectId" validate:"omitempty,uuid" hidden:"true"`
		ApplicationID *string `json:"applicationId" validate:"omitempty,uuid" doc:"Optional application context to scope the test payload"`
		URL           string  `json:"url" validate:"required" doc:"Webhook URL to test"`
		SigningSecret *string `json:"signingSecret" validate:"omitempty,max=256" doc:"Optional signing secret for HMAC signature"`
	}
}

type testWebhookRes struct {
	Success bool    `json:"success"`
	Error   *string `json:"error,omitempty"`
}

func parseOptionalUUID(s *string) *uuid.UUID {
	if s == nil || *s == "" {
		return nil
	}
	id, err := uuid.Parse(*s)
	if err != nil {
		return nil
	}
	return &id
}

func (h *Handler) register(r *route.Router, v version) {
	authModes := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"PKI Alerting"}
	deprecated := v == v2

	route.Register(r, route.Route[createReq, alertRes]{
		Method: http.MethodPost, Path: "/", OperationID: v.operationID("createPkiAlert"), Tags: tags,
		Description: "Deprecated: legacy PKI alerts can no longer be created. Use the alerts API (/api/v1/alerts) instead.",
		Deprecated:  deprecated, RateLimit: route.WriteLimit, Auth: authModes,
		Validate: func(_ context.Context, req *createReq) error { return req.Body.validate(false) },
		Handler: func(ctx context.Context, req *createReq) (*alertRes, error) {
			if _, _, err := h.activeProject(ctx, req.Body.ProjectID); err != nil {
				return nil, err
			}
			return nil, service.ErrLegacyWritesBlocked
		},
	})

	listHandler := func(ctx context.Context, req *listReq) ([]*service.View, int, error) {
		actor, projectID, err := h.activeProject(ctx, req.ProjectID)
		if err != nil {
			return nil, 0, err
		}
		in := service.ListInput{
			ProjectID: projectID, ApplicationID: parseOptionalUUID(req.ApplicationID), Search: req.Search,
			Limit: req.Limit, Offset: req.Offset,
		}
		if req.EventType != nil {
			et := models.EventType(*req.EventType)
			in.EventType = &et
		}
		if req.Enabled != nil {
			// z.coerce.boolean() is Boolean(value): any non-empty string, "false" included, is true.
			enabled := *req.Enabled != ""
			in.Enabled = &enabled
		}
		return h.svc.List(ctx, actor, in)
	}
	listDescription := "Deprecated: application alerts are managed with the alerts API (/api/v1/alerts). List PKI alerts."
	if v == v2 {
		route.Register(r, route.Route[listReq, listRes]{
			Method: http.MethodGet, Path: "/", OperationID: "listPkiAlerts", Tags: tags, Description: listDescription,
			Deprecated: true, RateLimit: route.ReadLimit, Auth: authModes,
			Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
				views, total, err := listHandler(ctx, req)
				if err != nil {
					return nil, err
				}
				res := &listRes{Alerts: make([]listedAlert, 0, len(views)), Total: total}
				for _, view := range views {
					res.Alerts = append(res.Alerts, listedAlert{alert: toAlert(view), LastRun: toLastRun(view)})
				}
				return res, nil
			},
		})
	} else {
		route.Register(r, route.Route[listReq, listResV1]{
			Method: http.MethodGet, Path: "/", OperationID: "listPkiAlertsV1", Tags: tags, Description: listDescription,
			RateLimit: route.ReadLimit, Auth: authModes,
			Handler: func(ctx context.Context, req *listReq) (*listResV1, error) {
				views, total, err := listHandler(ctx, req)
				if err != nil {
					return nil, err
				}
				res := &listResV1{Alerts: make([]listedAlertV1, 0, len(views)), Total: total}
				for _, view := range views {
					res.Alerts = append(res.Alerts, listedAlertV1{listedAlert: listedAlert{alert: toAlert(view), LastRun: toLastRun(view)}})
				}
				return res, nil
			},
		})
	}

	route.Register(r, route.Route[alertIDReq, alertRes]{
		Method: http.MethodGet, Path: "/{alertId}", OperationID: v.operationID("getPkiAlert"), Tags: tags,
		Description: "Deprecated: application alerts are managed with the alerts API (/api/v1/alerts). Get a PKI alert by ID.",
		Deprecated:  deprecated, RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *alertIDReq) (*alertRes, error) {
			actor, _, err := h.activeProject(ctx, req.ProjectID)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.Get(ctx, actor, uuid.MustParse(req.AlertID), nil)
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, h.auditEvent(v, AuditGet, view)); err != nil {
				return nil, err
			}
			return &alertRes{Alert: toAlert(view)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, alertRes]{
		Method: http.MethodPatch, Path: "/{alertId}", OperationID: v.operationID("updatePkiAlert"), Tags: tags,
		Description: "Deprecated: legacy PKI alerts can no longer be edited. Use the alerts API (/api/v1/alerts) instead.",
		Deprecated:  deprecated, RateLimit: route.WriteLimit, Auth: authModes,
		Validate: func(_ context.Context, req *updateReq) error { return req.Body.validate(true) },
		Handler: func(ctx context.Context, req *updateReq) (*alertRes, error) {
			if _, _, err := h.activeProject(ctx, req.Body.ProjectID); err != nil {
				return nil, err
			}
			return nil, service.ErrLegacyWritesBlocked
		},
	})

	route.Register(r, route.Route[alertIDReq, alertRes]{
		Method: http.MethodDelete, Path: "/{alertId}", OperationID: v.operationID("deletePkiAlert"), Tags: tags,
		Description: "Deprecated: application alerts are managed with the alerts API (/api/v1/alerts). Delete a PKI alert.",
		Deprecated:  deprecated, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *alertIDReq) (*alertRes, error) {
			actor, _, err := h.activeProject(ctx, req.ProjectID)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.Delete(ctx, actor, uuid.MustParse(req.AlertID), nil)
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, h.auditEvent(v, AuditDelete, view)); err != nil {
				return nil, err
			}
			return &alertRes{Alert: toAlert(view)}, nil
		},
	})

	certificatesOperationID := ""
	if v == v2 {
		certificatesOperationID = "listPkiAlertCertificates"
	}
	route.Register(r, route.Route[certificatesReq, certificatesRes]{
		Method: http.MethodGet, Path: "/{alertId}/certificates", OperationID: certificatesOperationID, Tags: tags,
		Description: "List certificates that match an alert's filter rules", RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *certificatesReq) (*certificatesRes, error) {
			actor, _, err := h.activeProject(ctx, req.ProjectID)
			if err != nil {
				return nil, err
			}
			certs, total, err := h.svc.ListCertificates(ctx, actor, uuid.MustParse(req.AlertID), req.Limit, req.Offset)
			if err != nil {
				return nil, err
			}
			return &certificatesRes{Certificates: toCertificates(certs), Total: total}, nil
		},
	})

	route.Register(r, route.Route[previewReq, certificatesRes]{
		Method: http.MethodPost, Path: "/preview/certificates", OperationID: v.operationID("previewPkiAlertCertificates"),
		Tags: tags, Description: "Preview certificates that would match the given filter rules",
		RateLimit: route.WriteLimit, Auth: authModes,
		Validate: func(_ context.Context, req *previewReq) error { return req.validate() },
		Handler: func(ctx context.Context, req *previewReq) (*certificatesRes, error) {
			actor, projectID, err := h.activeProject(ctx, req.Body.ProjectID)
			if err != nil {
				return nil, err
			}
			in := service.PreviewInput{ProjectID: projectID, AlertBefore: req.Body.AlertBefore, Limit: 20}
			if req.Body.Limit != nil {
				in.Limit = *req.Body.Limit
			}
			if req.Body.Offset != nil {
				in.Offset = *req.Body.Offset
			}
			for _, f := range req.Body.Filters {
				in.Filters = append(in.Filters, f.rule())
			}
			certs, total, err := h.svc.Preview(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			return &certificatesRes{Certificates: toCertificates(certs), Total: total}, nil
		},
	})

	if v == v1 {
		return
	}
	route.Register(r, route.Route[testWebhookReq, testWebhookRes]{
		Method: http.MethodPost, Path: "/test-webhook", OperationID: "testPkiAlertWebhook", Tags: tags,
		Description: "Test a webhook configuration by sending a test payload", RateLimit: route.WriteLimit, Auth: authModes,
		Validate: func(_ context.Context, req *testWebhookReq) error {
			return validateHTTPSURL(req.Body.URL, "Webhook URL must use HTTPS", "url")
		},
		Handler: func(ctx context.Context, req *testWebhookReq) (*testWebhookRes, error) {
			actor, projectID, err := h.activeProject(ctx, req.Body.ProjectID)
			if err != nil {
				return nil, err
			}
			failure, err := h.svc.TestWebhook(ctx, actor, service.TestWebhookInput{
				ProjectID: projectID, ApplicationID: parseOptionalUUID(req.Body.ApplicationID), URL: req.Body.URL,
				SigningSecret: req.Body.SigningSecret,
			})
			if err != nil {
				return nil, err
			}
			return &testWebhookRes{Success: failure == nil, Error: failure}, nil
		},
	})
}

func (h *Handler) auditEvent(v version, kind AuditEventType, view *service.View) AuditEvent {
	ev := AuditEvent{Type: kind, ProjectID: view.Alert.ProjectID(), AlertID: view.Alert.ID()}
	if v == v1 {
		ev.ApplicationID = view.Alert.ApplicationID()
		ev.ApplicationName = view.Alert.ApplicationName()
	}
	return ev
}
