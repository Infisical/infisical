// Package handler declares the certificate inventory view routes. They are hidden from the public API docs.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	cmihandler "github.com/infisical/api/internal/domain/certificates/certmanagerinstance/handler"
	"github.com/infisical/api/internal/domain/certificates/inventoryview/models"
	"github.com/infisical/api/internal/domain/certificates/inventoryview/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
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

type View struct {
	ID              uuid.UUID       `json:"id"`
	ProjectID       string          `json:"projectId"`
	Name            string          `json:"name"`
	Filters         json.RawMessage `json:"filters"`
	Columns         json.RawMessage `json:"columns"`
	CreatedByUserID *uuid.UUID      `json:"createdByUserId"`
	CreatedAt       time.Time       `json:"createdAt"`
	UpdatedAt       time.Time       `json:"updatedAt"`
	IsShared        bool            `json:"isShared"`
	ApplicationID   *uuid.UUID      `json:"applicationId"`
}

func viewOf(v *models.View) View {
	r := v.Record()
	return View{
		ID: r.ID, ProjectID: r.ProjectID, Name: r.Name, Filters: r.Filters, Columns: r.Columns,
		CreatedByUserID: r.CreatedByUserID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, IsShared: r.IsShared,
		ApplicationID: r.ApplicationID,
	}
}

type listedView struct {
	View
	IsSystem bool `json:"isSystem"`
}

type systemFilters struct {
	Status         []string `json:"status,omitempty"`
	IncludeDeleted *bool    `json:"includeDeleted,omitempty"`
	NotAfterTo     string   `json:"notAfterTo,omitempty"`
}

type systemView struct {
	ID              string        `json:"id"`
	Name            string        `json:"name"`
	Filters         systemFilters `json:"filters"`
	Columns         *string       `json:"columns"`
	IsSystem        bool          `json:"isSystem"`
	CreatedByUserID *string       `json:"createdByUserId"`
}

var includeDeleted = true

// systemViews are the built-in views. The post-quantum views filter by key algorithm, which the TS response
// schema strips, so clients receive them with empty filters.
var systemViews = []systemView{
	{ID: "system-default", Name: "Default", IsSystem: true},
	{ID: "system-all", Name: "All Certificates", Filters: systemFilters{IncludeDeleted: &includeDeleted}, IsSystem: true},
	{ID: "system-expiring-7d", Name: "Expiring in 7 days", Filters: systemFilters{Status: []string{"active"}, NotAfterTo: "+7d"}, IsSystem: true},
	{ID: "system-expiring-30d", Name: "Expiring in 30 days", Filters: systemFilters{Status: []string{"active"}, NotAfterTo: "+30d"}, IsSystem: true},
	{ID: "system-renewed", Name: "Renewed", Filters: systemFilters{Status: []string{"renewed"}}, IsSystem: true},
	{ID: "system-expired", Name: "Expired", Filters: systemFilters{Status: []string{"expired"}}, IsSystem: true},
	{ID: "system-revoked", Name: "Revoked", Filters: systemFilters{Status: []string{"revoked"}}, IsSystem: true},
	{ID: "system-deleted", Name: "Deleted", Filters: systemFilters{Status: []string{"deleted"}}, IsSystem: true},
	{ID: "system-pqc", Name: "Post-Quantum (PQC)", IsSystem: true},
	{ID: "system-non-pqc", Name: "Classical (Non-PQC)", IsSystem: true},
}

type listReq struct {
	ProjectID     *string `query:"projectId" hidden:"true"`
	ApplicationID *string `query:"applicationId" validate:"omitempty,uuid"`
}

type listRes struct {
	SystemViews []systemView `json:"systemViews"`
	SharedViews []listedView `json:"sharedViews"`
	CustomViews []listedView `json:"customViews"`
}

type createReq struct {
	Body struct {
		ProjectID     *string         `json:"projectId" hidden:"true"`
		Name          string          `json:"name" validate:"required"`
		Filters       json.RawMessage `json:"filters"`
		Columns       *[]string       `json:"columns" validate:"omitempty,max=20,dive,oneof=sanCn serialNumber enrollmentMethod status health issuedAt expiresAt ca profile application algorithm source"`
		IsShared      *bool           `json:"isShared"`
		ApplicationID *string         `json:"applicationId" validate:"omitempty,uuid"`
	}
}

type updateReq struct {
	ViewID string `path:"viewId" validate:"uuid"`
	Body   struct {
		ProjectID *string         `json:"projectId" hidden:"true"`
		Name      *string         `json:"name"`
		Filters   json.RawMessage `json:"filters"`
		Columns   *[]string       `json:"columns" validate:"omitempty,max=20,dive,oneof=sanCn serialNumber enrollmentMethod status health issuedAt expiresAt ca profile application algorithm source"`
		IsShared  *bool           `json:"isShared"`
	}
}

type deleteReq struct {
	ViewID    string  `path:"viewId" validate:"uuid"`
	ProjectID *string `query:"projectId" hidden:"true"`
}

type viewRes struct {
	View View `json:"view"`
}

type changeMetadata struct {
	ViewID          uuid.UUID       `json:"viewId"`
	Name            string          `json:"name"`
	Filters         json.RawMessage `json:"filters,omitempty"`
	Columns         *[]string       `json:"columns,omitempty"`
	IsShared        *bool           `json:"isShared,omitempty"`
	ApplicationID   *uuid.UUID      `json:"applicationId,omitempty"`
	ApplicationName *string         `json:"applicationName,omitempty"`
}

type deleteMetadata struct {
	ViewID          string     `json:"viewId"`
	Name            string     `json:"name"`
	ApplicationID   *uuid.UUID `json:"applicationId,omitempty"`
	ApplicationName *string    `json:"applicationName,omitempty"`
}

var (
	tags       = []string{"PKI Certificates"}
	readModes  = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	writeModes = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
)

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func trimmedName(name string, path ...any) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", errutil.Issues(errutil.TooSmall(errutil.SizeString, 1, "", path...))
	}
	if len(name) > 255 {
		return "", errutil.Issues(errutil.TooBig(errutil.SizeString, 255, "", path...))
	}
	return name, nil
}

func columnsJSON(columns *[]string) []byte {
	if columns == nil {
		return nil
	}
	b, _ := json.Marshal(*columns)
	return b
}

func nonEmpty(s *string) *string {
	if s == nil || *s == "" {
		return nil
	}
	return s
}

func (h *Handler) actorAndProject(ctx context.Context, explicit *string) (*auth.Identity, string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, "", err
	}
	projectID, err := cmihandler.ActiveProject(ctx, h.projects, actor, deref(explicit))
	if err != nil {
		return nil, "", err
	}
	return actor, projectID, nil
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/certificate-inventory-views", OperationID: "listCertificateInventoryViews",
		Description: "List system and custom certificate inventory views.",
		Tags:        tags, Hidden: true, RateLimit: route.ReadLimit, Auth: readModes,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, projectID, err := h.actorAndProject(ctx, req.ProjectID)
			if err != nil {
				return nil, err
			}
			var applicationID *uuid.UUID
			if req.ApplicationID != nil {
				id := uuid.MustParse(*req.ApplicationID)
				applicationID = &id
			}
			shared, own, err := h.svc.List(ctx, actor, projectID, applicationID)
			if err != nil {
				return nil, err
			}
			res := &listRes{SystemViews: systemViews, SharedViews: []listedView{}, CustomViews: []listedView{}}
			for _, v := range shared {
				res.SharedViews = append(res.SharedViews, listedView{View: viewOf(v)})
			}
			for _, v := range own {
				res.CustomViews = append(res.CustomViews, listedView{View: viewOf(v)})
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[createReq, viewRes]{
		Method: http.MethodPost, Path: "/certificate-inventory-views", OperationID: "createCertificateInventoryView",
		Description: "Create a custom certificate inventory view.",
		Tags:        tags, Hidden: true, RateLimit: route.WriteLimit, Auth: writeModes,
		Handler: func(ctx context.Context, req *createReq) (*viewRes, error) {
			name, err := trimmedName(req.Body.Name, "name")
			if err != nil {
				return nil, err
			}
			filters, filtersDoc, err := parseFilters(req.Body.Filters)
			if err != nil {
				return nil, err
			}
			actor, projectID, err := h.actorAndProject(ctx, req.Body.ProjectID)
			if err != nil {
				return nil, err
			}
			in := service.CreateInput{
				ProjectID: projectID, Name: name, Filters: filters, Columns: columnsJSON(req.Body.Columns),
				IsShared: req.Body.IsShared != nil && *req.Body.IsShared,
			}
			if req.Body.ApplicationID != nil {
				id := uuid.MustParse(*req.Body.ApplicationID)
				in.ApplicationID = &id
			}
			saved, err := h.svc.Create(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, projectID, auditlog.Event{
				Type: auditlog.EventTypeCreateCertificateInventoryView,
				Metadata: changeMetadata{
					ViewID: saved.View.ID(), Name: saved.View.Name(), Filters: filtersDoc, Columns: req.Body.Columns,
					IsShared: req.Body.IsShared, ApplicationID: saved.View.ApplicationID(), ApplicationName: nonEmpty(saved.ApplicationName),
				},
			}); err != nil {
				return nil, err
			}
			return &viewRes{View: viewOf(saved.View)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, viewRes]{
		Method: http.MethodPatch, Path: "/certificate-inventory-views/{viewId}", OperationID: "updateCertificateInventoryView",
		Description: "Update a custom certificate inventory view.",
		Tags:        tags, Hidden: true, RateLimit: route.WriteLimit, Auth: writeModes,
		Handler: func(ctx context.Context, req *updateReq) (*viewRes, error) {
			var change models.Change
			if req.Body.Name != nil {
				name, err := trimmedName(*req.Body.Name, "name")
				if err != nil {
					return nil, err
				}
				change.Name = &name
			}
			var filtersDoc json.RawMessage
			if len(req.Body.Filters) > 0 && string(req.Body.Filters) != "null" {
				filters, doc, err := parseFilters(req.Body.Filters)
				if err != nil {
					return nil, err
				}
				change.Filters, filtersDoc = &filters, doc
			}
			change.Columns = columnsJSON(req.Body.Columns)
			change.IsShared = req.Body.IsShared
			actor, projectID, err := h.actorAndProject(ctx, req.Body.ProjectID)
			if err != nil {
				return nil, err
			}
			saved, err := h.svc.Update(ctx, actor, projectID, uuid.MustParse(req.ViewID), change)
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, projectID, auditlog.Event{
				Type: auditlog.EventTypeUpdateCertificateInventoryView,
				Metadata: changeMetadata{
					ViewID: saved.View.ID(), Name: saved.View.Name(), Filters: filtersDoc, Columns: req.Body.Columns,
					IsShared: req.Body.IsShared, ApplicationID: saved.View.ApplicationID(), ApplicationName: nonEmpty(saved.ApplicationName),
				},
			}); err != nil {
				return nil, err
			}
			return &viewRes{View: viewOf(saved.View)}, nil
		},
	})

	route.Register(r, route.Route[deleteReq, viewRes]{
		Method: http.MethodDelete, Path: "/certificate-inventory-views/{viewId}", OperationID: "deleteCertificateInventoryView",
		Description: "Delete a custom certificate inventory view.",
		Tags:        tags, Hidden: true, RateLimit: route.WriteLimit, Auth: writeModes,
		Handler: func(ctx context.Context, req *deleteReq) (*viewRes, error) {
			actor, projectID, err := h.actorAndProject(ctx, req.ProjectID)
			if err != nil {
				return nil, err
			}
			saved, err := h.svc.Delete(ctx, actor, projectID, uuid.MustParse(req.ViewID))
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, projectID, auditlog.Event{
				Type: auditlog.EventTypeDeleteCertificateInventoryView,
				Metadata: deleteMetadata{
					ViewID: req.ViewID, Name: saved.View.Name(), ApplicationID: saved.View.ApplicationID(),
					ApplicationName: nonEmpty(saved.ApplicationName),
				},
			}); err != nil {
				return nil, err
			}
			return &viewRes{View: viewOf(saved.View)}, nil
		},
	})
}
