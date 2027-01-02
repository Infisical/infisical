// Package handler declares the deprecated PKI alert routes, mounted at /api/v1/pki/alerts. The TS routes
// have no operation IDs.
package handler

import (
	"context"
	"net/http"
	"net/mail"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/legacypkialert/models"
	"github.com/infisical/api/internal/domain/certificates/legacypkialert/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type ActiveProject interface {
	Resolve(ctx context.Context, actor *auth.Identity, explicitProjectID, cookieProjectID string) (string, error)
}

type AuditEventType string

const (
	AuditCreate AuditEventType = "create-pki-alert"
	AuditGet    AuditEventType = "get-pki-alert"
	AuditUpdate AuditEventType = "update-pki-alert"
	AuditDelete AuditEventType = "delete-pki-alert"
)

// AuditEvent carries the alert; create and update also log its collection, name, days and recipients.
type AuditEvent struct {
	Type  AuditEventType
	Alert models.Alert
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

// activeProject mirrors the TS plugin on /api/v1/pki, which resolves and validates the Certificate Manager
// project before any handler runs.
func (h *Handler) activeProject(ctx context.Context, explicit string) (*auth.Identity, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	fromCookie := ""
	if cookie, err := route.Request(ctx).Cookie(activeProjectCookiePrefix + actor.OrgID.String()); err == nil {
		fromCookie = cookie.Value
	}
	if _, err := h.projects.Resolve(ctx, actor, explicit, fromCookie); err != nil {
		return nil, err
	}
	return actor, nil
}

type alert struct {
	ID              string    `json:"id"`
	CreatedAt       time.Time `json:"createdAt"`
	UpdatedAt       time.Time `json:"updatedAt"`
	ProjectID       string    `json:"projectId"`
	PkiCollectionID string    `json:"pkiCollectionId"`
	Name            string    `json:"name"`
	AlertBeforeDays int       `json:"alertBeforeDays"`
	RecipientEmails string    `json:"recipientEmails"`
}

func toAlert(a *models.Alert) *alert {
	return &alert{
		ID: a.ID.String(), CreatedAt: a.CreatedAt, UpdatedAt: a.UpdatedAt, ProjectID: a.ProjectID,
		PkiCollectionID: a.CollectionID.String(), Name: a.Name, AlertBeforeDays: a.AlertBeforeDays, RecipientEmails: a.RecipientEmails,
	}
}

type createReq struct {
	Body struct {
		ProjectID       string   `json:"projectId" validate:"required" doc:"The ID of the project to create the alert in."`
		PkiCollectionID string   `json:"pkiCollectionId" validate:"required" doc:"The ID of the PKI collection to bind to the alert."`
		Name            string   `json:"name" validate:"required" doc:"The name of the alert."`
		AlertBeforeDays *int     `json:"alertBeforeDays" validate:"required" doc:"The number of days before the certificate expires to trigger the alert."`
		Emails          []string `json:"emails" validate:"required" doc:"The email addresses to send the alert email to."`
	}
}

type alertIDReq struct {
	AlertID string `path:"alertId" doc:"The ID of the alert."`
}

type updateReq struct {
	AlertID string `path:"alertId" doc:"The ID of the alert to update."`
	Body    struct {
		Name            *string  `json:"name" doc:"The name of the alert to update to."`
		AlertBeforeDays *int     `json:"alertBeforeDays" doc:"The number of days before the certificate expires to trigger the alert to update to."`
		PkiCollectionID *string  `json:"pkiCollectionId" doc:"The ID of the PKI collection to bind to the alert to update to."`
		Emails          []string `json:"emails" doc:"The email addresses to send the alert email to update to."`
	}
}

func validateEmails(emails []string) error {
	issues := []errutil.Issue{}
	if len(emails) < models.MinRecipients {
		issues = append(issues, errutil.TooSmall(errutil.SizeArray, models.MinRecipients, "You must specify at least 1 email", "emails"))
	}
	if len(emails) > models.MaxRecipients {
		issues = append(issues, errutil.TooBig(errutil.SizeArray, models.MaxRecipients, "You can specify a maximum of 5 emails", "emails"))
	}
	for i, e := range emails {
		addr, err := mail.ParseAddress(e)
		if err != nil || addr.Address != e {
			issue := errutil.InvalidString("email", "emails", i)
			issue.Message = "Invalid email address"
			issues = append(issues, issue)
		}
	}
	if len(issues) == 0 {
		return nil
	}
	return errutil.Issues(issues...)
}

func trimAll(values []string) []string {
	if values == nil {
		return nil
	}
	out := make([]string, len(values))
	for i, v := range values {
		out[i] = strings.TrimSpace(v)
	}
	return out
}

// parseID turns a malformed ID into the not-found error of a well-formed unknown one.
func parseID(raw, notFound string) (uuid.UUID, error) {
	id, err := uuid.Parse(strings.TrimSpace(raw))
	if err != nil {
		return uuid.Nil, errutil.NotFound(notFound, strings.TrimSpace(raw))
	}
	return id, nil
}

const (
	alertNotFound      = "Alert with ID '%s' not found"
	collectionNotFound = "PKI collection with ID '%s' not found"
)

var (
	tags  = []string{"PKI Alerting"}
	modes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[createReq, alert]{
		Method: http.MethodPost, Path: "/", Tags: tags, Description: "Create PKI alert", RateLimit: route.WriteLimit, Auth: modes,
		Validate: func(_ context.Context, req *createReq) error {
			req.Body.Emails = trimAll(req.Body.Emails)
			return validateEmails(req.Body.Emails)
		},
		Handler: func(ctx context.Context, req *createReq) (*alert, error) {
			projectID := strings.TrimSpace(req.Body.ProjectID)
			actor, err := h.activeProject(ctx, projectID)
			if err != nil {
				return nil, err
			}
			collectionID, err := parseID(req.Body.PkiCollectionID, collectionNotFound)
			if err != nil {
				return nil, err
			}
			a, err := h.svc.Create(ctx, actor, service.CreateInput{
				ProjectID: projectID, CollectionID: collectionID, Name: strings.TrimSpace(req.Body.Name),
				AlertBeforeDays: *req.Body.AlertBeforeDays, Emails: req.Body.Emails,
			})
			if err != nil {
				return nil, err
			}
			return h.respond(ctx, actor, AuditCreate, a)
		},
	})

	route.Register(r, route.Route[alertIDReq, alert]{
		Method: http.MethodGet, Path: "/{alertId}", Tags: tags, Description: "Get PKI alert", RateLimit: route.ReadLimit, Auth: modes,
		Handler: func(ctx context.Context, req *alertIDReq) (*alert, error) {
			actor, err := h.activeProject(ctx, "")
			if err != nil {
				return nil, err
			}
			id, err := parseID(req.AlertID, alertNotFound)
			if err != nil {
				return nil, err
			}
			a, err := h.svc.Get(ctx, actor, id)
			if err != nil {
				return nil, err
			}
			return h.respond(ctx, actor, AuditGet, a)
		},
	})

	route.Register(r, route.Route[updateReq, alert]{
		Method: http.MethodPatch, Path: "/{alertId}", Tags: tags, Description: "Update PKI alert", RateLimit: route.ReadLimit, Auth: modes,
		Validate: func(_ context.Context, req *updateReq) error {
			if req.Body.Emails == nil {
				return nil
			}
			req.Body.Emails = trimAll(req.Body.Emails)
			return validateEmails(req.Body.Emails)
		},
		Handler: func(ctx context.Context, req *updateReq) (*alert, error) {
			actor, err := h.activeProject(ctx, "")
			if err != nil {
				return nil, err
			}
			id, err := parseID(req.AlertID, alertNotFound)
			if err != nil {
				return nil, err
			}
			changes := models.Changes{AlertBeforeDays: req.Body.AlertBeforeDays, Emails: req.Body.Emails}
			if req.Body.Name != nil {
				name := strings.TrimSpace(*req.Body.Name)
				changes.Name = &name
			}
			if req.Body.PkiCollectionID != nil && strings.TrimSpace(*req.Body.PkiCollectionID) != "" {
				collectionID, err := parseID(*req.Body.PkiCollectionID, collectionNotFound)
				if err != nil {
					return nil, err
				}
				changes.CollectionID = &collectionID
			}
			a, err := h.svc.Update(ctx, actor, id, changes)
			if err != nil {
				return nil, err
			}
			return h.respond(ctx, actor, AuditUpdate, a)
		},
	})

	route.Register(r, route.Route[alertIDReq, alert]{
		Method: http.MethodDelete, Path: "/{alertId}", Tags: tags, Description: "Delete PKI alert", RateLimit: route.WriteLimit, Auth: modes,
		Handler: func(ctx context.Context, req *alertIDReq) (*alert, error) {
			actor, err := h.activeProject(ctx, "")
			if err != nil {
				return nil, err
			}
			id, err := parseID(req.AlertID, alertNotFound)
			if err != nil {
				return nil, err
			}
			a, err := h.svc.Delete(ctx, actor, id)
			if err != nil {
				return nil, err
			}
			return h.respond(ctx, actor, AuditDelete, a)
		},
	})
}

func (h *Handler) respond(ctx context.Context, actor *auth.Identity, event AuditEventType, a *models.Alert) (*alert, error) {
	if err := h.audit.Record(ctx, actor, AuditEvent{Type: event, Alert: *a}); err != nil {
		return nil, err
	}
	return toAlert(a), nil
}

// AlertBefore is the audit form of the alert's day count.
func AlertBefore(a models.Alert) string { return strconv.Itoa(a.AlertBeforeDays) }
