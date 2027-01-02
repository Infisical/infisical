// Package handler exposes SCIM token management and the SCIM event log over HTTP.
// Spec: backend/src/domains/platform/user-federation/ee/router/scim-token-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	svc *service.Service
}

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

// scimToken is the wire shape (ScimTokensSchema).
type scimToken struct {
	ID                     string    `json:"id"`
	TTLDays                int64     `json:"ttlDays"`
	Description            string    `json:"description"`
	OrgID                  uuid.UUID `json:"orgId"`
	CreatedAt              time.Time `json:"createdAt"`
	UpdatedAt              time.Time `json:"updatedAt"`
	ExpiryNotificationSent *bool     `json:"expiryNotificationSent"`
}

func toToken(t *models.Token) scimToken {
	rec := t.Record()
	return scimToken{
		ID: rec.ID, TTLDays: rec.TTLDays, Description: rec.Description, OrgID: rec.OrgID,
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, ExpiryNotificationSent: rec.ExpiryNotificationSent,
	}
}

// scimEvent is the wire shape (ScimEventsSchema).
type scimEvent struct {
	ID        uuid.UUID       `json:"id"`
	OrgID     uuid.UUID       `json:"orgId"`
	EventType *string         `json:"eventType"`
	Event     json.RawMessage `json:"event"`
	CreatedAt time.Time       `json:"createdAt"`
	UpdatedAt time.Time       `json:"updatedAt"`
}

type (
	createReq struct {
		Body struct {
			OrganizationID string  `json:"organizationId" validate:"required"`
			Description    string  `json:"description"`
			TTLDays        float64 `json:"ttlDays" validate:"min=0,max=730"`
		}
	}
	createRes struct {
		ScimToken string `json:"scimToken"`
	}
	listReq struct {
		OrganizationID string `query:"organizationId" validate:"required"`
	}
	listRes struct {
		ScimTokens []scimToken `json:"scimTokens"`
	}
	deleteReq struct {
		ScimTokenID string `path:"scimTokenId"`
	}
	deleteRes struct {
		ScimToken scimToken `json:"scimToken"`
	}
	listEventsReq struct {
		Since  string `query:"since"`
		Limit  int    `query:"limit" default:"30" validate:"min=1,max=100"`
		Offset int    `query:"offset" default:"0" validate:"min=0"`
	}
	listEventsRes struct {
		ScimEvents []scimEvent `json:"scimEvents"`
	}
)

// orgID reads the organization a request names. One that is not an organization id cannot be the
// actor's org, so it is refused the way another org is.
func orgID(raw string) (uuid.UUID, error) {
	id, err := uuid.Parse(strings.TrimSpace(raw))
	if err != nil {
		return uuid.Nil, errutil.Forbidden("You are not a member of this organization with ID %s.", strings.TrimSpace(raw)).WithName("PermissionDenied")
	}
	return id, nil
}

// Register mounts the routes; the caller supplies the /api/v1/scim prefix.
func (h *Handler) Register(r *route.Router) {
	tags := []string{"SCIM"}

	route.Register(r, route.Route[createReq, createRes]{
		Method: http.MethodPost, Path: "/scim-tokens",
		OperationID: "createScimToken", Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *createReq) (*createRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			description := strings.TrimSpace(req.Body.Description)
			if utf8.RuneCountInString(description) > 255 {
				return nil, errutil.Invalid("String must contain at most 255 character(s)", "description")
			}
			org, err := orgID(req.Body.OrganizationID)
			if err != nil {
				return nil, err
			}
			token, err := h.svc.CreateToken(ctx, actor, org, description, int64(req.Body.TTLDays))
			if err != nil {
				return nil, err
			}
			return &createRes{ScimToken: token}, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/scim-tokens",
		OperationID: "listScimTokens", Tags: tags, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			org, err := orgID(req.OrganizationID)
			if err != nil {
				return nil, err
			}
			tokens, err := h.svc.ListTokens(ctx, actor, org)
			if err != nil {
				return nil, err
			}
			res := &listRes{ScimTokens: make([]scimToken, len(tokens))}
			for i, token := range tokens {
				res.ScimTokens[i] = toToken(token)
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[deleteReq, deleteRes]{
		Method: http.MethodDelete, Path: "/scim-tokens/{scimTokenId}",
		OperationID: "deleteScimToken", Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *deleteReq) (*deleteRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			token, err := h.svc.DeleteToken(ctx, actor, strings.TrimSpace(req.ScimTokenID))
			if err != nil {
				return nil, err
			}
			return &deleteRes{ScimToken: toToken(token)}, nil
		},
	})

	route.Register(r, route.Route[listEventsReq, listEventsRes]{
		Method: http.MethodGet, Path: "/scim-events",
		OperationID: "listScimEvents", Tags: tags, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *listEventsReq) (*listEventsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			events, err := h.svc.ListEvents(ctx, actor, service.EventQuery{
				Since: strings.TrimSpace(req.Since), Limit: req.Limit, Offset: req.Offset,
			})
			if err != nil {
				return nil, err
			}
			res := &listEventsRes{ScimEvents: make([]scimEvent, len(events))}
			for i, e := range events {
				res.ScimEvents[i] = scimEvent{ID: e.ID, OrgID: e.OrgID, EventType: e.EventType, Event: e.Event, CreatedAt: e.CreatedAt, UpdatedAt: e.UpdatedAt}
			}
			return res, nil
		},
	})
}
