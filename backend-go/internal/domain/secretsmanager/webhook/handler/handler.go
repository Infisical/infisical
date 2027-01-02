// Package handler exposes project webhooks over HTTP.
// Spec: backend/src/server/routes/v1/webhook-router.ts.
package handler

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"

	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/domain/secretsmanager/webhook/models"
	"github.com/infisical/api/internal/domain/secretsmanager/webhook/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Audit interface {
	RecordOrFail(context.Context, *auth.Identity, *audit.RecordInput) error
}

// Telemetry records product analytics in the background.
type Telemetry interface {
	Record(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, properties map[string]any)
}

type Handler struct {
	svc       *service.Service
	audit     Audit
	telemetry Telemetry
}

func New(svc *service.Service, audits Audit, telemetry Telemetry) *Handler {
	return &Handler{svc: svc, audit: audits, telemetry: telemetry}
}

type (
	Environment struct {
		ID   uuid.UUID `json:"id"`
		Name string    `json:"name"`
		Slug string    `json:"slug"`
	}
	EventFilter struct {
		EventName models.Event `json:"eventName" validate:"required" enum:"secrets.modified,secrets.rotation-failed,honey-token.triggered,secrets.change-request.modified,secrets.access-request.modified"`
	}
	// Webhook is the wire shape (sanitizedWebhookSchema).
	Webhook struct {
		ID                  uuid.UUID     `json:"id"`
		SecretPath          string        `json:"secretPath"`
		LastStatus          *string       `json:"lastStatus"`
		LastRunErrorMessage *string       `json:"lastRunErrorMessage"`
		IsDisabled          bool          `json:"isDisabled"`
		CreatedAt           time.Time     `json:"createdAt"`
		UpdatedAt           time.Time     `json:"updatedAt"`
		EnvID               uuid.UUID     `json:"envId"`
		Type                models.Type   `json:"type"`
		ProjectID           string        `json:"projectId"`
		Environment         Environment   `json:"environment"`
		EventsFilter        []EventFilter `json:"eventsFilter"`
	}
	WebhookWithURL struct {
		Webhook
		URL string `json:"url"`
	}
)

func toWebhook(hook *models.Webhook) Webhook {
	rec := hook.Record()
	filter := hook.EventsFilter()
	events := make([]EventFilter, len(filter))
	for i, e := range filter {
		events[i] = EventFilter{EventName: e}
	}
	return Webhook{
		ID: rec.ID, SecretPath: rec.SecretPath, LastStatus: rec.LastStatus, LastRunErrorMessage: rec.LastRunErrorMessage,
		IsDisabled: rec.IsDisabled, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, EnvID: rec.Environment.ID,
		Type: rec.Type, ProjectID: rec.ProjectID,
		Environment:  Environment{ID: rec.Environment.ID, Name: rec.Environment.Name, Slug: rec.Environment.Slug},
		EventsFilter: events,
	}
}

func eventNames(filters []EventFilter) []models.Event {
	out := make([]models.Event, len(filters))
	for i, f := range filters {
		out[i] = f.EventName
	}
	return out
}

func checkEvents(filters []EventFilter) error {
	for _, f := range filters {
		if !models.IsSubscribable(f.EventName) {
			return errutil.Invalid("Invalid enum value. Expected 'secrets.modified' | 'secrets.rotation-failed' | 'honey-token.triggered' | 'secrets.change-request.modified' | 'secrets.access-request.modified', received '"+string(f.EventName)+"'", "eventsFilter")
		}
	}
	return nil
}

type (
	createReq struct {
		Body struct {
			Type             *string       `json:"type"`
			ProjectID        string        `json:"projectId" validate:"required"`
			Environment      string        `json:"environment" validate:"required"`
			WebhookURL       string        `json:"webhookUrl" validate:"required"`
			WebhookSecretKey *string       `json:"webhookSecretKey"`
			SecretPath       *string       `json:"secretPath"`
			EventsFilter     []EventFilter `json:"eventsFilter"`
		}
	}
	updateReq struct {
		WebhookID string `path:"webhookId"`
		Body      struct {
			IsDisabled   *bool          `json:"isDisabled"`
			EventsFilter *[]EventFilter `json:"eventsFilter"`
		}
	}
	idReq struct {
		WebhookID string `path:"webhookId"`
	}
	listReq struct {
		ProjectID   string  `query:"projectId" validate:"required"`
		Environment *string `query:"environment"`
		SecretPath  *string `query:"secretPath"`
	}
	messageRes struct {
		Message string  `json:"message"`
		Webhook Webhook `json:"webhook"`
	}
	getRes struct {
		Webhook WebhookWithURL `json:"webhook"`
	}
	listRes struct {
		Message  string           `json:"message"`
		Webhooks []WebhookWithURL `json:"webhooks"`
	}
)

// Register mounts the routes; the caller supplies the /api/v1/webhooks prefix.
func (h *Handler) Register(r *route.Router) {
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

	route.Register(r, route.Route[createReq, messageRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createWebhook", RateLimit: route.WriteLimit, Auth: write,
		Validate: func(_ context.Context, req *createReq) error {
			b := &req.Body
			hookType := models.TypeGeneral
			if b.Type != nil {
				t, err := models.ParseType(*b.Type)
				if err != nil {
					return err
				}
				hookType = t
			}
			b.WebhookURL = strings.TrimSpace(b.WebhookURL)
			if u, err := url.Parse(b.WebhookURL); err != nil || u.Scheme == "" || u.Host == "" {
				return errutil.Invalid("Invalid url", "webhookUrl")
			}
			if err := checkEvents(b.EventsFilter); err != nil {
				return err
			}
			return models.CheckURL(hookType, b.WebhookURL)
		},
		Handler: func(ctx context.Context, req *createReq) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := req.Body
			in := service.CreateInput{
				ProjectID: strings.TrimSpace(b.ProjectID), Environment: strings.TrimSpace(b.Environment),
				URL: b.WebhookURL, SecretPath: "/", Type: models.TypeGeneral, Events: eventNames(b.EventsFilter),
			}
			if b.Type != nil {
				in.Type = models.Type(*b.Type)
			}
			if b.WebhookSecretKey != nil {
				in.SecretKey = strings.TrimSpace(*b.WebhookSecretKey)
			}
			if b.SecretPath != nil {
				in.SecretPath = models.NormalizePath(strings.TrimSpace(*b.SecretPath))
			}
			hook, err := h.svc.Create(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			wire := toWebhook(hook)
			if err := h.record(ctx, actor, audit.EventTypeCreateWebhook, wire, true); err != nil {
				return nil, err
			}
			var eventTypes []models.Event
			if b.EventsFilter != nil {
				eventTypes = in.Events
			}
			h.telemetry.Record(ctx, actor, telemetrymodels.EventWebhookCreated, map[string]any{
				"projectId": in.ProjectID, "environment": wire.Environment.Slug, "webhookId": wire.ID.String(),
				"type": string(in.Type), "eventTypes": eventTypes,
			})
			return &messageRes{Message: "Successfully created webhook", Webhook: wire}, nil
		},
	})

	route.Register(r, route.Route[updateReq, messageRes]{
		Method: http.MethodPatch, Path: "/{webhookId}", OperationID: "updateWebhook", RateLimit: route.WriteLimit, Auth: write,
		Validate: func(_ context.Context, req *updateReq) error {
			if req.Body.IsDisabled == nil && req.Body.EventsFilter == nil {
				return errutil.Invalid("At least one field is required", "")
			}
			if req.Body.EventsFilter != nil {
				return checkEvents(*req.Body.EventsFilter)
			}
			return nil
		},
		Handler: func(ctx context.Context, req *updateReq) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in := service.UpdateInput{IsDisabled: req.Body.IsDisabled}
			if req.Body.EventsFilter != nil {
				events := eventNames(*req.Body.EventsFilter)
				in.Events = &events
			}
			hook, err := h.svc.Update(ctx, actor, strings.TrimSpace(req.WebhookID), in)
			if err != nil {
				return nil, err
			}
			wire := toWebhook(hook)
			if err := h.record(ctx, actor, audit.EventTypeUpdateWebhookStatus, wire, true); err != nil {
				return nil, err
			}
			h.telemetry.Record(ctx, actor, telemetrymodels.EventWebhookUpdated, map[string]any{"webhookId": wire.ID.String(), "projectId": wire.ProjectID})
			return &messageRes{Message: "Successfully updated webhook", Webhook: wire}, nil
		},
	})

	route.Register(r, route.Route[idReq, messageRes]{
		Method: http.MethodDelete, Path: "/{webhookId}", OperationID: "deleteWebhook", RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *idReq) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			hook, err := h.svc.Delete(ctx, actor, strings.TrimSpace(req.WebhookID))
			if err != nil {
				return nil, err
			}
			wire := toWebhook(hook)
			if err := h.record(ctx, actor, audit.EventTypeDeleteWebhook, wire, false); err != nil {
				return nil, err
			}
			h.telemetry.Record(ctx, actor, telemetrymodels.EventWebhookDeleted, map[string]any{"webhookId": wire.ID.String(), "projectId": wire.ProjectID})
			return &messageRes{Message: "Successfully deleted webhook", Webhook: wire}, nil
		},
	})

	route.Register(r, route.Route[idReq, messageRes]{
		Method: http.MethodPost, Path: "/{webhookId}/test", OperationID: "testWebhook", RateLimit: route.WriteLimit,
		Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *idReq) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			hook, err := h.svc.Test(ctx, actor, strings.TrimSpace(req.WebhookID))
			if err != nil {
				return nil, err
			}
			return &messageRes{Message: "Successfully tested webhook", Webhook: toWebhook(hook)}, nil
		},
	})

	route.Register(r, route.Route[idReq, getRes]{
		Method: http.MethodGet, Path: "/{webhookId}", OperationID: "getWebhookById", RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *idReq) (*getRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			hook, err := h.svc.Get(ctx, actor, strings.TrimSpace(req.WebhookID))
			if err != nil {
				return nil, err
			}
			return &getRes{Webhook: WebhookWithURL{Webhook: toWebhook(hook.Webhook), URL: hook.URL}}, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listWebhooks", RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in := service.ListInput{ProjectID: strings.TrimSpace(req.ProjectID)}
			if req.Environment != nil {
				in.Environment = strings.TrimSpace(*req.Environment)
			}
			if req.SecretPath != nil && strings.TrimSpace(*req.SecretPath) != "" {
				in.SecretPath = models.NormalizePath(strings.TrimSpace(*req.SecretPath))
			}
			hooks, err := h.svc.List(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			res := &listRes{Message: "Successfully fetched webhook", Webhooks: make([]WebhookWithURL, len(hooks))}
			for i, hook := range hooks {
				res.Webhooks[i] = WebhookWithURL{Webhook: toWebhook(hook.Webhook), URL: hook.URL}
			}
			return res, nil
		},
	})
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, kind audit.EventType, wire Webhook, withFilter bool) error {
	metadata := map[string]any{
		"environment": wire.Environment.Slug, "webhookId": wire.ID.String(),
		"isDisabled": wire.IsDisabled, "secretPath": wire.SecretPath,
	}
	if withFilter {
		metadata["eventsFilter"] = wire.EventsFilter
	}
	return h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{ProjectID: wire.ProjectID, Event: audit.Event{Type: kind, Metadata: metadata}})
}
