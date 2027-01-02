package handler

import (
	"context"
	"net/http"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/emaildomain/models"
	"github.com/infisical/api/internal/domain/platform/emaildomain/service"
	"github.com/infisical/api/internal/domain/platform/emaildomain/store"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Audit interface {
	Record(context.Context, *auth.Identity, *audit.RecordInput)
}
type Telemetry interface {
	RecordEmailDomain(context.Context, *auth.Identity, audit.EventType, string, string)
}

type Handler struct {
	svc        *service.Service
	audit      Audit
	telemetry  Telemetry
	writeError func(http.ResponseWriter, *http.Request, error)
}

func New(svc *service.Service, a Audit, t Telemetry, writeError func(http.ResponseWriter, *http.Request, error)) *Handler {
	return &Handler{svc: svc, audit: a, telemetry: t, writeError: writeError}
}

type createReq struct {
	Body struct {
		Name *string `json:"domain"`
	}
}
type idReq struct {
	ID string `path:"emailDomainId" validate:"uuid"`
}
type adminCreateReq struct {
	Body struct {
		Org  string  `json:"orgId" validate:"uuid"`
		Name *string `json:"domain"`
	}
}
type adminListReq struct {
	Search string `query:"searchTerm" default:""`
	Offset int    `query:"offset" default:"0"`
	Limit  int    `query:"limit" default:"20" validate:"max=100"`
}
type record struct {
	ID       uuid.UUID     `json:"id"`
	OrgID    uuid.UUID     `json:"orgId"`
	Domain   string        `json:"domain"`
	Status   models.Status `json:"status"`
	Verified *string       `json:"verifiedAt"`
	Expires  string        `json:"codeExpiresAt"`
	Created  string        `json:"createdAt"`
	Updated  string        `json:"updatedAt"`
}
type txtRecord struct {
	Type  string `json:"type" enum:"TXT"`
	Name  string `json:"name"`
	Value string `json:"value"`
}
type view struct {
	record
	TXT txtRecord `json:"verificationRecord"`
}
type adminView struct {
	record
	Method     string `json:"verificationMethod"`
	Code       string `json:"verificationCode"`
	RecordName string `json:"verificationRecordName"`
}
type adminListed struct {
	adminView
	OrgName *string `json:"orgName"`
}
type oneRes struct {
	Domain view `json:"emailDomain"`
}
type listRes struct {
	Domains []view `json:"emailDomains"`
}
type adminOneRes struct {
	Domain adminView `json:"emailDomain"`
}
type adminListRes struct {
	Domains []adminListed `json:"emailDomains"`
	Total   int           `json:"total"`
}

func shapeRecord(r *models.Record) record {
	const format = "2006-01-02T15:04:05.000Z"
	out := record{ID: r.ID, OrgID: r.OrgID, Domain: r.Domain, Status: r.Status,
		Expires: r.ExpiresAt.UTC().Format(format), Created: r.CreatedAt.UTC().Format(format), Updated: r.UpdatedAt.UTC().Format(format)}
	if r.VerifiedAt != nil {
		v := r.VerifiedAt.UTC().Format(format)
		out.Verified = &v
	}
	return out
}
func shape(d *models.Domain) view {
	r := d.Record()
	return view{record: shapeRecord(&r), TXT: txtRecord{Type: "TXT", Name: d.RecordName(), Value: d.TXT()}}
}
func shapeAdmin(d *models.Domain) adminView {
	r := d.Record()
	return adminView{record: shapeRecord(&r), Method: r.Method, Code: r.Code, RecordName: r.RecordName}
}

func (h *Handler) Register(r *route.Router) {
	const path = "/api/v1/email-domains"
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"Email Domains"}
	route.Register(r, route.Route[createReq, oneRes]{Method: http.MethodPost, Path: path, Auth: write, RateLimit: route.WriteLimit,
		OperationID: "createEmailDomain", Tags: tags, Description: "Create email domain", Handler: h.create})
	route.Register(r, route.Route[idReq, oneRes]{Method: http.MethodPost, Path: path + "/{emailDomainId}/verify", Auth: write, RateLimit: route.WriteLimit,
		OperationID: "verifyEmailDomain", Tags: tags, Description: "Verify email domain", Handler: h.verify})
	route.Register(r, route.Route[route.Empty, listRes]{Method: http.MethodGet, Path: path, Auth: read, RateLimit: route.ReadLimit,
		OperationID: "listEmailDomains", Tags: tags, Description: "List email domains", Handler: h.list})
	route.Register(r, route.Route[idReq, oneRes]{Method: http.MethodDelete, Path: path + "/{emailDomainId}", Auth: write, RateLimit: route.WriteLimit,
		OperationID: "deleteEmailDomain", Tags: tags, Description: "Delete email domain", Handler: h.remove})
}

func (h *Handler) RegisterAdmin(r *route.Router) {
	a := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	m := []func(http.Handler) http.Handler{h.superAdmin}
	const path = "/api/v1/admin/email-domain-management/domains"
	route.Register(r, route.Route[adminListReq, adminListRes]{Method: http.MethodGet, Path: path, Auth: a, RateLimit: route.ReadLimit,
		OperationID: "listAdminEmailDomains", Middleware: m, Handler: h.listAdmin})
	route.Register(r, route.Route[adminCreateReq, adminOneRes]{Method: http.MethodPost, Path: path, Auth: a, RateLimit: route.WriteLimit,
		OperationID: "createAdminEmailDomain", Middleware: m, Handler: h.createAdmin})
	route.Register(r, route.Route[idReq, adminOneRes]{Method: http.MethodDelete, Path: path + "/{emailDomainId}", Auth: a, RateLimit: route.WriteLimit,
		OperationID: "deleteAdminEmailDomain", Middleware: m, Handler: h.deleteAdmin})
}

func (h *Handler) superAdmin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		actor, err := auth.IdentityFromContext(r.Context())
		if err == nil {
			err = auth.RequireSuperAdmin(actor)
		}
		if err != nil {
			h.writeError(w, r, err)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func domainName(raw *string, maxLength int) (string, error) {
	if raw == nil {
		return "", &errutil.ValidationError{Issues: []errutil.Issue{{Code: "invalid_type", Message: "Required", Path: []any{"domain"}}}}
	}
	name := models.Normalize(*raw)
	if name == "" {
		return "", &errutil.ValidationError{Issues: []errutil.Issue{{Code: "too_small", Message: "String must contain at least 1 character(s)", Path: []any{"domain"}}}}
	}
	if maxLength > 0 && len(utf16.Encode([]rune(name))) > maxLength {
		return "", &errutil.ValidationError{Issues: []errutil.Issue{{Code: "too_big", Message: "String must contain at most 255 character(s)", Path: []any{"domain"}}}}
	}
	return name, nil
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, d *models.Domain, event audit.EventType) *oneRes {
	r := d.Record()
	id := r.ID.String()
	var metadata any
	switch event {
	case audit.EventTypeCreateEmailDomain:
		metadata = audit.CreateEmailDomainEventMetadata{EmailDomainID: id, Domain: r.Domain}
	case audit.EventTypeVerifyEmailDomain:
		metadata = audit.VerifyEmailDomainEventMetadata{EmailDomainID: id, Domain: r.Domain}
	case audit.EventTypeDeleteEmailDomain:
		metadata = audit.DeleteEmailDomainEventMetadata{EmailDomainID: id, Domain: r.Domain}
	default:
		return &oneRes{Domain: shape(d)}
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{Type: event, Metadata: metadata}})
	h.telemetry.RecordEmailDomain(ctx, actor, event, r.ID.String(), r.Domain)
	return &oneRes{Domain: shape(d)}
}

func (h *Handler) create(ctx context.Context, req *createReq) (*oneRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	name, err := domainName(req.Body.Name, 255)
	if err != nil {
		return nil, err
	}
	d, err := h.svc.Create(ctx, actor, name)
	if err != nil {
		return nil, err
	}
	return h.record(ctx, actor, d, audit.EventTypeCreateEmailDomain), nil
}
func (h *Handler) verify(ctx context.Context, req *idReq) (*oneRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	d, err := h.svc.Verify(ctx, actor, uuid.MustParse(req.ID))
	if err != nil {
		return nil, err
	}
	return h.record(ctx, actor, d, audit.EventTypeVerifyEmailDomain), nil
}
func (h *Handler) list(ctx context.Context, _ *route.Empty) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := h.svc.List(ctx, actor)
	if err != nil {
		return nil, err
	}
	out := make([]view, 0, len(rows))
	for _, d := range rows {
		out = append(out, shape(d))
	}
	return &listRes{Domains: out}, nil
}
func (h *Handler) remove(ctx context.Context, req *idReq) (*oneRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	d, err := h.svc.Delete(ctx, actor, uuid.MustParse(req.ID))
	if err != nil {
		return nil, err
	}
	return h.record(ctx, actor, d, audit.EventTypeDeleteEmailDomain), nil
}
func (h *Handler) listAdmin(ctx context.Context, req *adminListReq) (*adminListRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	rows, total, err := h.svc.ListAdmin(ctx, actor, store.Query{Search: req.Search, Offset: req.Offset, Limit: req.Limit})
	if err != nil {
		return nil, err
	}
	out := make([]adminListed, 0, len(rows))
	for _, entry := range rows {
		out = append(out, adminListed{adminView: shapeAdmin(entry.Domain), OrgName: entry.OrgName})
	}
	return &adminListRes{Domains: out, Total: total}, nil
}
func (h *Handler) createAdmin(ctx context.Context, req *adminCreateReq) (*adminOneRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	name, err := domainName(req.Body.Name, 0)
	if err != nil {
		return nil, err
	}
	d, err := h.svc.CreateAdmin(ctx, actor, uuid.MustParse(req.Body.Org), name)
	if err != nil {
		return nil, err
	}
	return &adminOneRes{Domain: shapeAdmin(d)}, nil
}
func (h *Handler) deleteAdmin(ctx context.Context, req *idReq) (*adminOneRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	d, err := h.svc.DeleteAdmin(ctx, actor, uuid.MustParse(req.ID))
	if err != nil {
		return nil, err
	}
	return &adminOneRes{Domain: shapeAdmin(d)}, nil
}
