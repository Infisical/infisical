// Package handler declares the /api/v1/honey-tokens routes.
// Spec: backend/src/ee/routes/v1/honey-token-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/honeytoken/models"
	"github.com/infisical/api/internal/domain/secretscanning/honeytoken/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type environmentView struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
	Slug string    `json:"slug"`
}

type folderView struct {
	Path string `json:"path"`
}

type detailsView struct {
	ID             uuid.UUID         `json:"id"`
	Name           string            `json:"name"`
	Description    *string           `json:"description"`
	Type           models.Type       `json:"type"`
	Status         models.Status     `json:"status"`
	ProjectID      string            `json:"projectId"`
	FolderID       uuid.UUID         `json:"folderId"`
	SecretsMapping map[string]string `json:"secretsMapping"`
	CreatedAt      time.Time         `json:"createdAt"`
	UpdatedAt      time.Time         `json:"updatedAt"`
	Config         models.Config     `json:"config"`
	LastCheckError *string           `json:"lastCheckError"`
	Environment    *environmentView  `json:"environment"`
	Folder         *folderView       `json:"folder"`
	OpenEvents     int               `json:"openEvents"`
}

// toDetailsView names the folder by its own name under "path", as TS does.
func toDetailsView(d *service.Details) detailsView {
	ht := d.HoneyToken
	v := detailsView{
		ID: ht.ID, Name: ht.Name, Description: ht.Description, Type: ht.Type, Status: ht.Status, ProjectID: ht.ProjectID,
		FolderID: ht.FolderID, SecretsMapping: ht.SecretsMapping, CreatedAt: ht.CreatedAt, UpdatedAt: ht.UpdatedAt,
		Config: ht.Config, LastCheckError: ht.LastCheckError, OpenEvents: d.OpenEvents,
	}
	if ht.Environment != nil {
		v.Environment = &environmentView{ID: ht.Environment.ID, Name: ht.Environment.Name, Slug: ht.Environment.Slug}
	}
	if ht.FolderName != nil {
		v.Folder = &folderView{Path: *ht.FolderName}
	}
	return v
}

type eventView struct {
	ID           uuid.UUID       `json:"id"`
	HoneyTokenID uuid.UUID       `json:"honeyTokenId"`
	EventType    string          `json:"eventType"`
	Metadata     json.RawMessage `json:"metadata"`
	CreatedAt    time.Time       `json:"createdAt"`
	UpdatedAt    time.Time       `json:"updatedAt"`
}

type limitsReq struct {
	ProjectID string `query:"projectId" validate:"required"`
}

type limitsRes struct {
	Used  int  `json:"used"`
	Limit *int `json:"limit"`
}

type idReq struct {
	ID uuid.UUID `path:"id"`
}

type detailsRes struct {
	HoneyToken detailsView `json:"honeyToken"`
}

type eventsReq struct {
	ID     uuid.UUID `path:"id"`
	Offset int       `query:"offset" default:"0" validate:"min=0"`
	Limit  int       `query:"limit" default:"25" validate:"min=1,max=100"`
}

type eventsRes struct {
	Events     []eventView `json:"events"`
	TotalCount int         `json:"totalCount"`
}

func (h *Handler) Register(r *route.Router) {
	jwtOAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)

	route.Register(r, route.Route[limitsReq, limitsRes]{
		Method: http.MethodGet, Path: "/limits", OperationID: "getHoneyTokenLimits",
		RateLimit: route.ReadLimit, Auth: jwtOAuth,
		Handler: func(ctx context.Context, req *limitsReq) (*limitsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			limits, err := h.svc.Limits(ctx, actor, strings.TrimSpace(req.ProjectID))
			if err != nil {
				return nil, err
			}
			return &limitsRes{Used: limits.Used, Limit: limits.Limit}, nil
		},
	})

	route.Register(r, route.Route[idReq, detailsRes]{
		Method: http.MethodGet, Path: "/{id}", OperationID: "getHoneyToken",
		RateLimit: route.ReadLimit, Auth: jwtOAuth,
		Handler: func(ctx context.Context, req *idReq) (*detailsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			details, err := h.svc.Get(ctx, actor, req.ID)
			if err != nil {
				return nil, err
			}
			return &detailsRes{HoneyToken: toDetailsView(details)}, nil
		},
	})

	route.Register(r, route.Route[eventsReq, eventsRes]{
		Method: http.MethodGet, Path: "/{id}/events", OperationID: "listHoneyTokenEvents",
		RateLimit: route.ReadLimit, Auth: jwtOAuth,
		Handler: func(ctx context.Context, req *eventsReq) (*eventsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			page, err := h.svc.Events(ctx, actor, req.ID, req.Offset, req.Limit)
			if err != nil {
				return nil, err
			}
			events := make([]eventView, len(page.Events))
			for i, e := range page.Events {
				events[i] = eventView{ID: e.ID, HoneyTokenID: e.HoneyTokenID, EventType: e.EventType, Metadata: e.Metadata, CreatedAt: e.CreatedAt, UpdatedAt: e.UpdatedAt}
			}
			return &eventsRes{Events: events, TotalCount: page.TotalCount}, nil
		},
	})
}
