package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/trustedip/models"
	"github.com/infisical/api/internal/domain/platform/trustedip/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Audit interface {
	RecordOrFail(context.Context, *auth.Identity, *audit.RecordInput) error
}

type Handler struct {
	svc   *service.Service
	audit Audit
}

func New(svc *service.Service, audits Audit) *Handler { return &Handler{svc: svc, audit: audits} }

type listReq struct {
	ProjectID string `path:"projectId"`
}
type deleteReq struct {
	ProjectID string `path:"projectId"`
	ID        string `path:"trustedIpId"`
}
type addReq struct {
	ProjectID string `path:"projectId"`
	Body      struct {
		IP      *string `json:"ipAddress"`
		Comment comment `json:"comment,omitempty"`
		Active  *bool   `json:"isActive"`
	}
}
type updateReq struct {
	ProjectID string `path:"projectId"`
	ID        string `path:"trustedIpId"`
	Body      struct {
		IP      *string `json:"ipAddress"`
		Comment comment `json:"comment,omitempty"`
	}
}

type entry struct {
	ID        uuid.UUID `json:"id"`
	IP        string    `json:"ipAddress"`
	Type      string    `json:"type"`
	Prefix    *int      `json:"prefix"`
	Active    *bool     `json:"isActive"`
	Comment   *string   `json:"comment"`
	ProjectID string    `json:"projectId"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

type comment string

func (c *comment) UnmarshalJSON(data []byte) error {
	if string(data) == "null" {
		return &json.UnmarshalTypeError{Value: "null", Type: reflect.TypeFor[string](), Field: "comment"}
	}
	return json.Unmarshal(data, (*string)(c))
}

func trim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		return (unicode.IsSpace(r) && r != '\u0085') || r == '\uFEFF'
	})
}

type oneRes struct {
	TrustedIP entry `json:"trustedIp"`
}
type listRes struct {
	TrustedIPs []entry `json:"trustedIps"`
}

func (e *entry) MarshalJSON() ([]byte, error) {
	const format = "2006-01-02T15:04:05.000Z"
	type fields entry
	return json.Marshal(struct {
		Created string `json:"createdAt"`
		Updated string `json:"updatedAt"`
		*fields
	}{e.CreatedAt.UTC().Format(format), e.UpdatedAt.UTC().Format(format), (*fields)(e)})
}

func shape(e *models.Entry) entry {
	return entry{ID: e.ID, IP: e.Address.IP, Type: e.Address.Family, Prefix: e.Address.Prefix, Active: e.Active,
		Comment: e.Comment, ProjectID: e.ProjectID, CreatedAt: e.CreatedAt.UTC().Truncate(time.Millisecond), UpdatedAt: e.UpdatedAt.UTC().Truncate(time.Millisecond)}
}

func (h *Handler) Register(r *route.Router) {
	const base = "/{projectId}/trusted-ips"
	writeAuth := route.Auth(auth.AuthModeJWT)
	route.Register(r, route.Route[listReq, listRes]{Method: http.MethodGet, Path: base, OperationID: "listTrustedIps",
		RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), Handler: h.list})
	route.Register(r, route.Route[addReq, oneRes]{Method: http.MethodPost, Path: base, OperationID: "addTrustedIp",
		RateLimit: route.WriteLimit, Auth: writeAuth, Handler: h.add})
	route.Register(r, route.Route[updateReq, oneRes]{Method: http.MethodPatch, Path: base + "/{trustedIpId}", OperationID: "updateTrustedIp",
		RateLimit: route.WriteLimit, Auth: writeAuth, Handler: h.update})
	route.Register(r, route.Route[deleteReq, oneRes]{Method: http.MethodDelete, Path: base + "/{trustedIpId}", OperationID: "deleteTrustedIp",
		RateLimit: route.WriteLimit, Auth: writeAuth, Handler: h.remove})
}

func required(field string) error {
	return &errutil.ValidationError{Issues: []errutil.Issue{{Code: "invalid_type", Message: "Required", Path: []any{field}}}}
}

func validateBody(ip, comment string) error {
	if len(utf16.Encode([]rune(ip))) > 64 {
		return errutil.Invalid("String must contain at most 64 character(s)", "ipAddress")
	}
	if len(utf16.Encode([]rune(comment))) > 255 {
		return errutil.Invalid("String must contain at most 255 character(s)", "comment")
	}
	return nil
}

func (h *Handler) list(ctx context.Context, req *listReq) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := h.svc.List(ctx, actor, trim(req.ProjectID))
	if err != nil {
		return nil, err
	}
	out := &listRes{TrustedIPs: make([]entry, len(rows))}
	for i := range rows {
		out.TrustedIPs[i] = shape(&rows[i])
	}
	return out, nil
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, row *models.Entry, kind audit.EventType) (*oneRes, error) {
	err := h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{ProjectID: row.ProjectID, Event: audit.Event{
		Type: kind, Metadata: map[string]any{"trustedIpId": row.ID.String(), "ipAddress": row.Address.IP, "prefix": row.Address.Prefix},
	}})
	if err != nil {
		return nil, err
	}
	return &oneRes{TrustedIP: shape(row)}, nil
}

func (h *Handler) add(ctx context.Context, req *addReq) (*oneRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if req.Body.IP == nil {
		return nil, required("ipAddress")
	}
	ip, comment := trim(*req.Body.IP), trim(string(req.Body.Comment))
	if err := validateBody(ip, comment); err != nil {
		return nil, err
	}
	if req.Body.Active == nil {
		return nil, required("isActive")
	}
	row, err := h.svc.Add(ctx, actor, trim(req.ProjectID), ip, comment, *req.Body.Active)
	if err != nil {
		return nil, err
	}
	return h.record(ctx, actor, row, audit.EventTypeAddTrustedIp)
}

func (h *Handler) update(ctx context.Context, req *updateReq) (*oneRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if req.Body.IP == nil {
		return nil, required("ipAddress")
	}
	ip, comment := trim(*req.Body.IP), trim(string(req.Body.Comment))
	if err := validateBody(ip, comment); err != nil {
		return nil, err
	}
	row, err := h.svc.Update(ctx, actor, trim(req.ProjectID), trim(req.ID), ip, comment)
	if err != nil {
		return nil, err
	}
	return h.record(ctx, actor, row, audit.EventTypeUpdateTrustedIp)
}

func (h *Handler) remove(ctx context.Context, req *deleteReq) (*oneRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	row, err := h.svc.Delete(ctx, actor, trim(req.ProjectID), trim(req.ID))
	if err != nil {
		return nil, err
	}
	return h.record(ctx, actor, row, audit.EventTypeDeleteTrustedIp)
}
