// Package handler serves /api/v1/identity-templates.
// Spec: backend/src/domains/platform/machine-identities/ee/router/identity-template-router.ts.
package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/models"
	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/service"
	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const templateDeletedMessage = "Template deleted successfully"

// Recorder writes an audit log for the acting identity; it never fails the request.
type Recorder interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

type Deps struct {
	Service  *service.Service
	Recorder Recorder
}

type Handler struct {
	svc      *service.Service
	recorder Recorder
}

func New(deps *Deps) *Handler {
	return &Handler{svc: deps.Service, recorder: deps.Recorder}
}

type Template struct {
	ID             string         `json:"id"`
	TemplateFields map[string]any `json:"templateFields"`
	OrgID          string         `json:"orgId"`
	Name           string         `json:"name"`
	AuthMethod     string         `json:"authMethod"`
	CreatedAt      time.Time      `json:"createdAt"`
	UpdatedAt      time.Time      `json:"updatedAt"`
}

func toTemplate(v *service.View) *Template {
	return &Template{
		ID: v.Template.ID(), TemplateFields: v.Fields, OrgID: v.Template.OrgID(), Name: v.Template.Name(),
		AuthMethod: v.Template.AuthMethod(), CreatedAt: v.Template.CreatedAt(), UpdatedAt: v.Template.UpdatedAt(),
	}
}

func toTemplates(views []*service.View) []*Template {
	out := make([]*Template, len(views))
	for i, v := range views {
		out[i] = toTemplate(v)
	}
	return out
}

type createReq struct {
	Body struct {
		Name           *string        `json:"name" doc:"The name of the template."`
		AuthMethod     string         `json:"authMethod" doc:"The auth method of the template."`
		TemplateFields map[string]any `json:"templateFields" doc:"The settings the template holds for its auth method."`
	}
}

type updateReq struct {
	TemplateID string `path:"templateId"`
	Body       struct {
		Name           *string        `json:"name" doc:"The new name of the template."`
		TemplateFields map[string]any `json:"templateFields" doc:"The template fields to change."`
	}
}

type templateIDReq struct {
	TemplateID string `path:"templateId"`
}

type searchReq struct {
	Limit  float64 `query:"limit" default:"5"`
	Offset float64 `query:"offset" default:"0"`
	Search *string `query:"search"`
}

type searchRes struct {
	Templates  []*Template `json:"templates"`
	TotalCount int         `json:"totalCount"`
}

type listReq struct {
	AuthMethod string `query:"authMethod" enum:"ldap,kubernetes,oidc"`
}

type deleteRes struct {
	Message string `json:"message"`
}

type usage struct {
	IdentityID   string `json:"identityId"`
	IdentityName string `json:"identityName"`
}

type unlinkReq struct {
	TemplateID string `path:"templateId"`
	Body       struct {
		IdentityIDs []string `json:"identityIds" validate:"required" doc:"The identities to unlink from the template."`
	}
}

// emptyOK answers an empty 200, as TS always has for delete-usage: the declared array was never returned.
type emptyOK struct{}

func (emptyOK) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.WriteHeader(http.StatusOK)
	return nil
}

func parseName(name *string) (*string, error) {
	if name == nil {
		return nil, nil
	}
	trimmed := strings.TrimSpace(*name)
	if trimmed == "" {
		return nil, errutil.Invalid(msgNameRequired, "name")
	}
	if len(trimmed) > 64 {
		return nil, errutil.Invalid(msgNameMaxLength, "name")
	}
	return &trimmed, nil
}

func parseMethod(method, path string) (models.Method, error) {
	switch models.Method(method) {
	case models.MethodLDAP, models.MethodKubernetes, models.MethodOIDC:
		return models.Method(method), nil
	}
	return "", errutil.Invalid("Invalid discriminator value. Expected 'ldap' | 'kubernetes' | 'oidc'", path)
}

func (h *Handler) Register(r *route.Router) {
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"Identity Templates"}

	route.Register(r, route.Route[createReq, Template]{
		Method: http.MethodPost, Path: "/", OperationID: "createIdentityAuthTemplate", Description: "Create identity auth template",
		Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *createReq) (*Template, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			method, err := parseMethod(req.Body.AuthMethod, "authMethod")
			if err != nil {
				return nil, err
			}
			if req.Body.Name == nil {
				return nil, errutil.Invalid("Required", "name")
			}
			name, err := parseName(req.Body.Name)
			if err != nil {
				return nil, err
			}
			if req.Body.TemplateFields == nil {
				return nil, errutil.Invalid("Required", "templateFields")
			}
			fields, err := parseCreateFields(method, req.Body.TemplateFields)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.Create(ctx, actor, service.CreateInput{Name: *name, AuthMethod: method, Fields: fields})
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeMachineIdentityAuthTemplateCreate, Metadata: templateMetadata{TemplateID: view.Template.ID(), Name: view.Template.Name()},
			}})
			return toTemplate(view), nil
		},
	})

	route.Register(r, route.Route[updateReq, Template]{
		Method: http.MethodPatch, Path: "/{templateId}", OperationID: "updateIdentityAuthTemplate", Description: "Update identity auth template",
		Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *updateReq) (*Template, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			name, err := parseName(req.Body.Name)
			if err != nil {
				return nil, err
			}
			var patch map[string]any
			if req.Body.TemplateFields != nil {
				if patch, err = parsePatchFields(req.Body.TemplateFields); err != nil {
					return nil, err
				}
			}
			view, propagation, err := h.svc.Update(ctx, actor, service.UpdateInput{TemplateID: req.TemplateID, Name: name, Patch: patch})
			if err != nil {
				return nil, err
			}
			h.auditPropagation(ctx, actor, propagation)
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeMachineIdentityAuthTemplateUpdate, Metadata: templateMetadata{TemplateID: view.Template.ID(), Name: view.Template.Name()},
			}})
			return toTemplate(view), nil
		},
	})

	route.Register(r, route.Route[templateIDReq, deleteRes]{
		Method: http.MethodDelete, Path: "/{templateId}", OperationID: "deleteIdentityAuthTemplate", Description: "Delete identity auth template",
		Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *templateIDReq) (*deleteRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			deleted, propagation, err := h.svc.Delete(ctx, actor, req.TemplateID)
			if err != nil {
				return nil, err
			}
			h.auditPropagation(ctx, actor, propagation)
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeMachineIdentityAuthTemplateDelete, Metadata: templateMetadata{TemplateID: deleted.ID, Name: deleted.Name},
			}})
			return &deleteRes{Message: templateDeletedMessage}, nil
		},
	})

	// /search is registered before /{templateId} only for readability: chi prefers the static segment.
	route.Register(r, route.Route[searchReq, searchRes]{
		Method: http.MethodGet, Path: "/search", OperationID: "searchIdentityAuthTemplates", Description: "List identity auth templates",
		Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Validate: func(_ context.Context, req *searchReq) error {
			if req.Limit <= 0 {
				return errutil.Invalid("Number must be greater than 0", "limit")
			}
			if req.Limit > 100 {
				return errutil.Invalid("Number must be less than or equal to 100", "limit")
			}
			if req.Offset < 0 {
				return errutil.Invalid("Number must be greater than or equal to 0", "offset")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *searchReq) (*searchRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			limit, offset := int(req.Limit), int(req.Offset)
			page := store.Page{Limit: &limit, Offset: &offset}
			if req.Search != nil {
				page.Search = *req.Search
			}
			views, total, err := h.svc.List(ctx, actor, page)
			if err != nil {
				return nil, err
			}
			return &searchRes{Templates: toTemplates(views), TotalCount: total}, nil
		},
	})

	route.Register(r, route.Route[templateIDReq, Template]{
		Method: http.MethodGet, Path: "/{templateId}", OperationID: "getIdentityAuthTemplate", Description: "Get identity auth template by ID",
		Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *templateIDReq) (*Template, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.Get(ctx, actor, req.TemplateID)
			if err != nil {
				return nil, err
			}
			return toTemplate(view), nil
		},
	})

	route.Register(r, route.Route[listReq, []*Template]{
		Method: http.MethodGet, Path: "/", OperationID: "listIdentityAuthTemplates", Description: "Get identity auth templates by authentication method",
		Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *listReq) (*[]*Template, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			method, err := parseMethod(req.AuthMethod, "authMethod")
			if err != nil {
				return nil, errutil.Invalid("Invalid enum value. Expected 'ldap' | 'kubernetes' | 'oidc', received '"+req.AuthMethod+"'", "authMethod")
			}
			views, err := h.svc.ListByAuthMethod(ctx, actor, method)
			if err != nil {
				return nil, err
			}
			out := toTemplates(views)
			return &out, nil
		},
	})

	route.Register(r, route.Route[templateIDReq, []usage]{
		Method: http.MethodGet, Path: "/{templateId}/usage", OperationID: "getIdentityAuthTemplateUsage", Description: "Get template usage by template ID",
		Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *templateIDReq) (*[]usage, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, err := h.svc.ListUsages(ctx, actor, req.TemplateID)
			if err != nil {
				return nil, err
			}
			out := make([]usage, len(found))
			for i, u := range found {
				out[i] = usage{IdentityID: u.IdentityID, IdentityName: u.IdentityName}
			}
			return &out, nil
		},
	})

	route.Register(r, route.Route[unlinkReq, emptyOK]{
		Method: http.MethodPost, Path: "/{templateId}/delete-usage", OperationID: "deleteIdentityAuthTemplateUsage", Description: "Unlink identity auth template usage",
		Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *unlinkReq) (*emptyOK, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			propagation, err := h.svc.UnlinkUsages(ctx, actor, req.TemplateID, req.Body.IdentityIDs)
			if err != nil {
				return nil, err
			}
			h.auditPropagation(ctx, actor, propagation)
			return &emptyOK{}, nil
		},
	})
}

type templateMetadata struct {
	TemplateID string `json:"templateId"`
	Name       string `json:"name"`
}

type propagationMetadata struct {
	IdentityID   string `json:"identityId"`
	IdentityName string `json:"identityName"`
	TemplateID   string `json:"templateId"`
	TemplateName string `json:"templateName"`
}

// auditPropagation records an auth update on every identity a template change rewrote.
func (h *Handler) auditPropagation(ctx context.Context, actor *auth.Identity, p *service.Propagation) {
	if p == nil {
		return
	}
	var eventType auditlog.EventType
	switch models.Method(p.AuthMethod) {
	case models.MethodKubernetes:
		eventType = auditlog.EventTypeUpdateIdentityKubenetesAuth
	case models.MethodLDAP:
		eventType = auditlog.EventTypeUpdateIdentityLdapAuth
	case models.MethodOIDC:
		eventType = auditlog.EventTypeUpdateIdentityOidcAuth
	}
	for _, identity := range p.Identities {
		h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{Type: eventType, Metadata: propagationMetadata{
			IdentityID: identity.ID, IdentityName: identity.Name, TemplateID: p.TemplateID, TemplateName: p.TemplateName,
		}}})
	}
}
