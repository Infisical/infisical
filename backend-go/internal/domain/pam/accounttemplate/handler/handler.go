// Package handler exposes PAM account templates over HTTP under /api/v1/pam/account-templates.
// Spec: backend/src/ee/routes/v1/pam-routers/pam-account-template-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/accounttemplate/models"
	"github.com/infisical/api/internal/domain/pam/accounttemplate/service"
	"github.com/infisical/api/internal/domain/pam/accounttemplate/store"
	"github.com/infisical/api/internal/domain/pam/accounttype"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Auditor records audit events.
type Auditor interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit Auditor
}

func New(svc *service.Service, auditor Auditor) *Handler { return &Handler{svc: svc, audit: auditor} }

// Template is the wire shape (SanitizedTemplateSchema).
type Template struct {
	ID                    uuid.UUID       `json:"id"`
	Name                  string          `json:"name"`
	Description           *string         `json:"description"`
	Type                  string          `json:"type"`
	Policies              json.RawMessage `json:"policies"`
	Settings              json.RawMessage `json:"settings"`
	GatewayID             *uuid.UUID      `json:"gatewayId"`
	GatewayPoolID         *uuid.UUID      `json:"gatewayPoolId"`
	RecordingConnectionID *uuid.UUID      `json:"recordingConnectionId"`
	CreatedAt             time.Time       `json:"createdAt"`
	UpdatedAt             time.Time       `json:"updatedAt"`
}

func toTemplate(t *models.Template) Template {
	r := t.Record()
	return Template{
		ID: r.ID, Name: r.Name, Description: r.Description, Type: string(r.Type), Policies: r.Policies,
		Settings: r.Settings, GatewayID: r.GatewayID, GatewayPoolID: r.GatewayPoolID,
		RecordingConnectionID: r.RecordingConnectionID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
}

type ListedTemplate struct {
	Template
	AccountCount int `json:"accountCount"`
}

type RotationImpact struct {
	WillRotate           int `json:"willRotate"`
	NeedsRotationAccount int `json:"needsRotationAccount"`
}

type DetailedTemplate struct {
	Template
	AccountCount   int            `json:"accountCount"`
	RotationImpact RotationImpact `json:"rotationImpact"`
}

type (
	listReq struct {
		Search *string `query:"search" doc:"Filter templates by name"`
		Type   *string `query:"type" doc:"Filter by account type"`
	}
	listRes struct {
		Templates []ListedTemplate `json:"templates"`
	}
	idReq struct {
		TemplateID uuid.UUID `path:"templateId" doc:"The ID of the template"`
	}
	getRes struct {
		Template DetailedTemplate `json:"template"`
	}
	createReq struct {
		Body createBody
	}
	updateReq struct {
		TemplateID uuid.UUID `path:"templateId" doc:"The ID of the template"`
		Body       updateBody
	}
	writeRes struct {
		Template     Template `json:"template"`
		CorsProbeURL *string  `json:"corsProbeUrl"`
	}
	deleteRes struct {
		Template Template `json:"template"`
	}
)

func (h *Handler) Register(r *route.Router) {
	auth3 := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"PAM Account Templates"}

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listPamAccountTemplates", Tags: tags,
		Description: "List all PAM account templates", RateLimit: route.ReadLimit, Auth: auth3,
		Validate: func(_ context.Context, req *listReq) error {
			if req.Type == nil {
				return nil
			}
			return validateType(*req.Type, "type")
		},
		Handler: h.list,
	})
	route.Register(r, route.Route[idReq, getRes]{
		Method: http.MethodGet, Path: "/{templateId}", OperationID: "getPamAccountTemplateById", Tags: tags,
		Description: "Get a PAM account template by ID", RateLimit: route.ReadLimit, Auth: auth3,
		Handler: h.get,
	})
	route.Register(r, route.Route[createReq, writeRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createPamAccountTemplate", Tags: tags,
		Description: "Create a new PAM account template", RateLimit: route.WriteLimit, Auth: auth3,
		Handler: h.create,
	})
	route.Register(r, route.Route[updateReq, writeRes]{
		Method: http.MethodPatch, Path: "/{templateId}", OperationID: "updatePamAccountTemplate", Tags: tags,
		Description: "Update a PAM account template", RateLimit: route.WriteLimit, Auth: auth3,
		Handler: h.update,
	})
	route.Register(r, route.Route[idReq, deleteRes]{
		Method: http.MethodDelete, Path: "/{templateId}", OperationID: "deletePamAccountTemplate", Tags: tags,
		Description: "Delete a PAM account template", RateLimit: route.WriteLimit,
		Auth:    route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: h.delete,
	})
}

func (h *Handler) list(ctx context.Context, req *listReq) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	f := store.Filter{}
	if req.Search != nil {
		f.Search = *req.Search
	}
	if req.Type != nil {
		f.Type = accounttype.Type(*req.Type)
	}
	items, err := h.svc.List(ctx, actor, f)
	if err != nil {
		return nil, err
	}
	res := &listRes{Templates: make([]ListedTemplate, len(items))}
	for i, item := range items {
		res.Templates[i] = ListedTemplate{Template: toTemplate(item.Template), AccountCount: item.AccountCount}
	}
	return res, nil
}

func (h *Handler) get(ctx context.Context, req *idReq) (*getRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	d, err := h.svc.Get(ctx, actor, req.TemplateID)
	if err != nil {
		return nil, err
	}
	return &getRes{Template: DetailedTemplate{
		Template: toTemplate(d.Template), AccountCount: d.AccountCount,
		RotationImpact: RotationImpact{WillRotate: d.RotationImpact.WillRotate, NeedsRotationAccount: d.RotationImpact.NeedsRotationAccount},
	}}, nil
}

func (h *Handler) create(ctx context.Context, req *createReq) (*writeRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := req.Body
	if err := b.validate(); err != nil {
		return nil, err
	}
	w, err := h.svc.Create(ctx, actor, &service.CreateInput{
		Name: b.name, Description: b.description, Type: b.accountType, Policies: b.policies, Settings: b.settings,
		GatewayID: b.gatewayID, GatewayPoolID: b.gatewayPoolID, RecordingConnectionID: b.recordingConnectionID,
	})
	if err != nil {
		return nil, err
	}
	t := w.Template
	h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: t.ProjectID(), Event: audit.Event{
		Type: audit.EventTypePamAccountTemplateCreate,
		Metadata: audit.PamAccountTemplateCreateEventMetadata{
			TemplateID: t.ID().String(), Name: t.Name(), AccountType: string(b.accountType),
		},
	}})
	return &writeRes{Template: toTemplate(t), CorsProbeURL: w.CorsProbeURL}, nil
}

func (h *Handler) update(ctx context.Context, req *updateReq) (*writeRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	change, err := req.Body.change()
	if err != nil {
		return nil, err
	}
	w, err := h.svc.Update(ctx, actor, &service.UpdateInput{ID: req.TemplateID, Change: change})
	if err != nil {
		return nil, err
	}
	t := w.Template
	h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: t.ProjectID(), Event: audit.Event{
		Type:     audit.EventTypePamAccountTemplateUpdate,
		Metadata: audit.PamAccountTemplateUpdateEventMetadata{TemplateID: t.ID().String(), Name: change.Name},
	}})
	return &writeRes{Template: toTemplate(t), CorsProbeURL: w.CorsProbeURL}, nil
}

func (h *Handler) delete(ctx context.Context, req *idReq) (*deleteRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	t, err := h.svc.Delete(ctx, actor, req.TemplateID)
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: t.ProjectID(), Event: audit.Event{
		Type:     audit.EventTypePamAccountTemplateDelete,
		Metadata: audit.PamAccountTemplateDeleteEventMetadata{TemplateID: t.ID().String(), Name: t.Name()},
	}})
	return &deleteRes{Template: toTemplate(t)}, nil
}
