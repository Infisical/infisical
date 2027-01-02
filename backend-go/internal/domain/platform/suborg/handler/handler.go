package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	org "github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/suborg/models"
	"github.com/infisical/api/internal/domain/platform/suborg/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Audit interface {
	Record(context.Context, *auth.Identity, *audit.RecordInput)
}

type Telemetry interface {
	Created(context.Context, *auth.Identity, *models.Record)
}

type Handler struct {
	svc       *service.Service
	audit     Audit
	telemetry Telemetry
}

func New(svc *service.Service, audits Audit, telemetry Telemetry) *Handler {
	return &Handler{svc: svc, audit: audits, telemetry: telemetry}
}

type body struct {
	Name *string `json:"name"`
	Slug *string `json:"slug"`
}
type createReq struct {
	Body struct {
		Name string  `json:"name"`
		Slug *string `json:"slug"`
	}
}
type idReq struct {
	ID string `path:"subOrgId"`
}
type renameReq struct {
	ID   string `path:"subOrgId"`
	Body body
}
type listReq struct {
	Limit          int     `query:"limit" default:"25" validate:"min=1,max=1000"`
	Offset         int     `query:"offset" default:"0" validate:"min=0"`
	Search         string  `query:"search"`
	OrderBy        string  `query:"orderBy" default:"name" validate:"oneof=name"`
	OrderDirection string  `query:"orderDirection" default:"asc" validate:"oneof=asc desc"`
	Accessible     *string `query:"isAccessible" validate:"omitempty,oneof=true false"`
}

type organization struct {
	ID          uuid.UUID `json:"id"`
	Name        string    `json:"name"`
	Slug        string    `json:"slug"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
	ParentOrgID uuid.UUID `json:"parentOrgId"`
}

type orgRes struct {
	Organization organization `json:"organization"`
}
type listRes struct {
	Organizations []organization `json:"organizations"`
	TotalCount    int            `json:"totalCount"`
}

func shape(row *models.Record) organization {
	return organization{ID: row.ID, Name: row.Name, Slug: row.Slug, ParentOrgID: row.ParentID,
		CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}
}

func (h *Handler) Register(r *route.Router) {
	modes := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"Sub Organizations"}
	route.Register(r, route.Route[createReq, orgRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createSubOrganization", Description: "Create a sub organization",
		Tags: tags, RateLimit: route.WriteLimit, Auth: modes, Handler: h.create,
	})
	route.Register(r, route.Route[idReq, orgRes]{
		Method: http.MethodDelete, Path: "/{subOrgId}", OperationID: "deleteSubOrganization", Description: "Delete a sub organization",
		Tags: tags, RateLimit: route.WriteLimit, Auth: modes, Handler: h.remove,
	})
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listSubOrganizations", Description: "List of sub organizations",
		Tags: tags, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth), Handler: h.list,
	})
	route.Register(r, route.Route[renameReq, orgRes]{
		Method: http.MethodPatch, Path: "/{subOrgId}", OperationID: "updateSubOrganization", Description: "Update a sub organization",
		Tags: tags, RateLimit: route.WriteLimit, Auth: modes, Handler: h.rename,
	})
	route.Register(r, route.Route[idReq, orgRes]{
		Method: http.MethodPost, Path: "/{subOrgId}/memberships", OperationID: "createSubOrganizationMembership", Description: "Join a sub organization",
		Tags: tags, RateLimit: route.WriteLimit, Auth: modes, Handler: h.join,
	})
}

func parseID(raw string) uuid.UUID {
	id, err := uuid.Parse(strings.TrimSpace(raw))
	if err != nil {
		return uuid.Nil
	}
	return id
}
func (h *Handler) record(ctx context.Context, actor *auth.Identity, event audit.EventType, row *models.Record) *orgRes {
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
		Type: event, Metadata: map[string]any{"name": row.Name, "slug": row.Slug, "organizationId": row.ID},
	}})
	return &orgRes{Organization: shape(row)}
}
func (h *Handler) create(ctx context.Context, req *createReq) (*orgRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	row, err := h.svc.Create(ctx, actor, models.Change{Name: &req.Body.Name, Slug: req.Body.Slug})
	if err != nil {
		return nil, err
	}
	res := h.record(ctx, actor, audit.EventTypeCreateSubOrganization, row)
	h.telemetry.Created(ctx, actor, row)
	return res, nil
}
func (h *Handler) remove(ctx context.Context, req *idReq) (*orgRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	row, err := h.svc.Delete(ctx, actor, parseID(req.ID))
	if err != nil {
		return nil, err
	}
	return h.record(ctx, actor, audit.EventTypeDeleteSubOrganization, row), nil
}
func (h *Handler) list(ctx context.Context, req *listReq) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	page, err := h.svc.List(ctx, actor, org.SubOrgQuery{
		Limit: &req.Limit, Offset: req.Offset, Search: strings.TrimSpace(req.Search), Order: org.SubOrgOrder(req.OrderDirection),
	}, req.Accessible != nil && *req.Accessible == "true")
	if err != nil {
		return nil, err
	}
	out := &listRes{Organizations: make([]organization, len(page.SubOrgs)), TotalCount: page.TotalCount}
	for i, row := range page.SubOrgs {
		out.Organizations[i] = shape(models.FromOrganization(row))
	}
	return out, nil
}
func (h *Handler) rename(ctx context.Context, req *renameReq) (*orgRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	row, err := h.svc.Rename(ctx, actor, parseID(req.ID), models.Change{Name: req.Body.Name, Slug: req.Body.Slug})
	if err != nil {
		return nil, err
	}
	return h.record(ctx, actor, audit.EventTypeUpdateSubOrganization, row), nil
}
func (h *Handler) join(ctx context.Context, req *idReq) (*orgRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	row, err := h.svc.Join(ctx, actor, parseID(req.ID))
	if err != nil {
		return nil, err
	}
	return h.record(ctx, actor, audit.EventTypeJoinSubOrganization, row), nil
}
