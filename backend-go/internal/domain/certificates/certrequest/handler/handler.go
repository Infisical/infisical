// Package handler serves the certificate request routes under /api/v1/cert-manager/certificates.
package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	certhandler "github.com/infisical/api/internal/domain/certificates/certificate/handler"
	"github.com/infisical/api/internal/domain/certificates/certrequest/models"
	"github.com/infisical/api/internal/domain/certificates/certrequest/service"
	"github.com/infisical/api/internal/domain/certificates/certrequest/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/projectid"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	RecordOrFail(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput) error
}

type Handler struct {
	svc                *service.Service
	audit              AuditLog
	certManagerProject func(http.Handler) http.Handler
}

func New(svc *service.Service, audit AuditLog, certManagerProject func(http.Handler) http.Handler) *Handler {
	return &Handler{svc: svc, audit: audit, certManagerProject: certManagerProject}
}

var (
	tags     = []string{"PKI Certificates"}
	allModes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

func (h *Handler) record(ctx context.Context, actor *auth.Identity, projectID string, t auditlog.EventType, metadata any) error {
	return h.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{Type: t, Metadata: metadata}, ProjectID: projectID})
}

type requestIDReq struct {
	RequestID string `path:"requestId" validate:"uuid"`
}

type BasicConstraints struct {
	IsCA       bool `json:"isCA"`
	PathLength *int `json:"pathLength,omitempty"`
}

type CustomExtension struct {
	OID          string  `json:"oid"`
	Critical     bool    `json:"critical"`
	Value        string  `json:"value"`
	DisplayValue *string `json:"displayValue,omitempty"`
}

type MetadataEntry struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type getRes struct {
	Status               string            `json:"status"`
	Certificate          *string           `json:"certificate"`
	CertificateChain     *string           `json:"certificateChain"`
	CertificateID        *string           `json:"certificateId"`
	PrivateKey           *string           `json:"privateKey"`
	SerialNumber         *string           `json:"serialNumber"`
	CertificateDeletedAt *certhandler.Time `json:"certificateDeletedAt,omitempty"`
	ErrorMessage         *string           `json:"errorMessage"`
	PendingMessage       *string           `json:"pendingMessage"`
	CommonName           *string           `json:"commonName"`
	Organization         *string           `json:"organization"`
	OrganizationalUnit   *string           `json:"organizationalUnit"`
	Country              *string           `json:"country"`
	State                *string           `json:"state"`
	Locality             *string           `json:"locality"`
	DomainComponents     []string          `json:"domainComponents"`
	BasicConstraints     *BasicConstraints `json:"basicConstraints"`
	Metadata             []MetadataEntry   `json:"metadata"`
	CustomExtensions     []CustomExtension `json:"customExtensions"`
	ApplicationID        *string           `json:"applicationId"`
	ApplicationName      *string           `json:"applicationName"`
	ProfileName          *string           `json:"profileName"`
	CreatedAt            certhandler.Time  `json:"createdAt"`
	UpdatedAt            certhandler.Time  `json:"updatedAt"`
}

func idString(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}

func toGetRes(v *service.View) *getRes {
	r := v.Request
	res := &getRes{
		Status: string(r.Status), Certificate: v.CertificatePEM, CertificateChain: v.CertificateChain, PrivateKey: v.PrivateKey,
		ErrorMessage: r.ErrorMessage, PendingMessage: r.PendingMessage, CommonName: r.CommonName, Organization: r.Organization,
		OrganizationalUnit: r.OrganizationalUnit, Country: r.Country, State: r.State, Locality: r.Locality,
		DomainComponents: r.DomainComponentList(), ApplicationID: idString(r.ApplicationID), ApplicationName: v.ApplicationName,
		ProfileName: r.ProfileName, CreatedAt: certhandler.Time(r.CreatedAt), UpdatedAt: certhandler.Time(r.UpdatedAt),
		Metadata: make([]MetadataEntry, len(v.Metadata)),
	}
	if r.BasicConstraints != nil {
		res.BasicConstraints = &BasicConstraints{IsCA: r.BasicConstraints.IsCA, PathLength: r.BasicConstraints.PathLength}
	}
	for i, m := range v.Metadata {
		res.Metadata[i] = MetadataEntry{Key: m.Key, Value: m.Value}
	}
	if r.CustomExtensions != nil {
		res.CustomExtensions = make([]CustomExtension, len(r.CustomExtensions))
		for i, e := range r.CustomExtensions {
			res.CustomExtensions[i] = CustomExtension{OID: e.OID, Critical: e.Critical, Value: e.Value, DisplayValue: e.DisplayValue()}
		}
	}
	if issued := r.IssuedCertificate(); issued != nil {
		res.CertificateID, res.SerialNumber = idString(&issued.ID), &issued.SerialNumber
	} else if r.Certificate != nil && r.Certificate.DeletedAt != nil {
		deletedAt := certhandler.Time(*r.Certificate.DeletedAt)
		res.CertificateDeletedAt = &deletedAt
	}
	return res
}

type listQuery struct {
	Offset     int      `query:"offset" default:"0" validate:"min=0"`
	Limit      int      `query:"limit" default:"20" validate:"min=1,max=100"`
	Search     *string  `query:"search"`
	Status     *string  `query:"status" validate:"omitempty,oneof=pending_approval pending pending_validation issued failed rejected"`
	FromDate   *string  `query:"fromDate"`
	ToDate     *string  `query:"toDate"`
	ProfileIDs []string `query:"profileIds" validate:"omitempty,dive,uuid"`
	SortBy     *string  `query:"sortBy"`
	SortOrder  *string  `query:"sortOrder" validate:"omitempty,oneof=asc desc"`
}

type MetadataFilter struct {
	Key   string  `json:"key" validate:"required,max=255"`
	Value *string `json:"value" validate:"omitempty,max=1020"`
}

type searchReq struct {
	Body struct {
		Offset        *int             `json:"offset" validate:"omitempty,min=0"`
		Limit         *int             `json:"limit" validate:"omitempty,min=1,max=100"`
		Search        *string          `json:"search"`
		Status        *string          `json:"status" validate:"omitempty,oneof=pending_approval pending pending_validation issued failed rejected"`
		FromDate      *string          `json:"fromDate"`
		ToDate        *string          `json:"toDate"`
		ProfileIDs    []string         `json:"profileIds" validate:"omitempty,dive,uuid"`
		ApplicationID *string          `json:"applicationId" validate:"omitempty,uuid"`
		SortBy        *string          `json:"sortBy"`
		SortOrder     *string          `json:"sortOrder" validate:"omitempty,oneof=asc desc"`
		Metadata      []MetadataFilter `json:"metadata" validate:"omitempty,dive"`
	}
}

type LinkedCertificate struct {
	ID           string `json:"id"`
	SerialNumber string `json:"serialNumber"`
	Status       string `json:"status"`
}

type ListedRequest struct {
	ID                string             `json:"id"`
	Status            string             `json:"status"`
	CommonName        *string            `json:"commonName"`
	AltNames          *string            `json:"altNames"`
	ProfileID         *string            `json:"profileId"`
	ProfileName       *string            `json:"profileName"`
	CaID              *string            `json:"caId"`
	CertificateID     *string            `json:"certificateId"`
	ApprovalRequestID *string            `json:"approvalRequestId"`
	ErrorMessage      *string            `json:"errorMessage"`
	PendingMessage    *string            `json:"pendingMessage"`
	CreatedAt         certhandler.Time   `json:"createdAt"`
	UpdatedAt         certhandler.Time   `json:"updatedAt"`
	Certificate       *LinkedCertificate `json:"certificate"`
}

type listRes struct {
	CertificateRequests []ListedRequest `json:"certificateRequests"`
	TotalCount          int             `json:"totalCount"`
}

type cancelRes struct {
	Status       string  `json:"status"`
	Cancelled    bool    `json:"cancelled"`
	ErrorMessage *string `json:"errorMessage"`
}

type listFilters struct {
	offset, limit                    int
	search, status, from, to, sortBy *string
	sortOrder, applicationID         *string
	profileIDs                       []string
	metadata                         []MetadataFilter
}

func trimmed(s *string) string {
	if s == nil {
		return ""
	}
	return strings.TrimSpace(*s)
}

func (f listFilters) query(projectID string) (store.ListQuery, error) {
	q := store.ListQuery{ProjectID: projectID, Offset: f.offset, Limit: f.limit, Search: trimmed(f.search),
		SortBy: store.ParseSort(trimmed(f.sortBy)), Ascending: f.sortOrder != nil && *f.sortOrder == "asc"}
	if f.status != nil {
		st, _ := models.ParseStatus(*f.status)
		q.Status = &st
	}
	var err error
	if q.FromDate, err = parseDate(f.from, "fromDate"); err != nil {
		return q, err
	}
	if q.ToDate, err = parseDate(f.to, "toDate"); err != nil {
		return q, err
	}
	for _, id := range f.profileIDs {
		q.ProfileIDs = append(q.ProfileIDs, uuid.MustParse(strings.TrimSpace(id)))
	}
	if f.applicationID != nil {
		id := uuid.MustParse(*f.applicationID)
		q.ApplicationID = &id
	}
	for _, m := range f.metadata {
		filter := store.MetadataFilter{Key: strings.TrimSpace(m.Key)}
		if m.Value != nil {
			v := strings.TrimSpace(*m.Value)
			filter.Value = &v
		}
		q.Metadata = append(q.Metadata, filter)
	}
	return q, nil
}

func parseDate(s *string, field string) (*time.Time, error) {
	if s == nil {
		return nil, nil
	}
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.000", "2006-01-02T15:04:05", "2006-01-02"} {
		if t, err := time.Parse(layout, *s); err == nil {
			return &t, nil
		}
	}
	return nil, errutil.Issues(errutil.Issue{Code: "invalid_date", Message: "Invalid date", Path: []any{field}})
}

func toListRes(res *service.ListResult) *listRes {
	out := &listRes{CertificateRequests: make([]ListedRequest, len(res.Requests)), TotalCount: res.TotalCount}
	for i, r := range res.Requests {
		item := ListedRequest{
			ID: r.ID.String(), Status: string(r.Status), CommonName: r.CommonName, ProfileID: idString(r.ProfileID),
			ProfileName: r.ProfileName, CaID: idString(r.CaID), CertificateID: idString(r.CertificateID),
			ApprovalRequestID: idString(r.ApprovalRequestID), ErrorMessage: r.ErrorMessage, PendingMessage: r.PendingMessage,
			CreatedAt: certhandler.Time(r.CreatedAt), UpdatedAt: certhandler.Time(r.UpdatedAt),
		}
		if r.AltNames != nil {
			joined := strings.Join(r.AltNameValues(), ",")
			item.AltNames = &joined
		}
		if r.Certificate != nil {
			item.Certificate = &LinkedCertificate{ID: r.Certificate.ID.String(), SerialNumber: r.Certificate.SerialNumber, Status: r.Certificate.Status}
		}
		out.CertificateRequests[i] = item
	}
	return out
}

func (h *Handler) list(ctx context.Context, f listFilters) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	projectID := projectid.CertManager(ctx)
	q, err := f.query(projectID)
	if err != nil {
		return nil, err
	}
	res, err := h.svc.List(ctx, actor, q)
	if err != nil {
		return nil, err
	}
	ids := make([]string, len(res.Requests))
	for i, r := range res.Requests {
		ids[i] = r.ID.String()
	}
	meta := auditlog.ListCertificateRequestsEventMetadata{Offset: f.offset, Limit: f.limit, Status: f.status, Count: len(ids), CertificateRequestIDs: ids}
	if f.search != nil {
		s := trimmed(f.search)
		meta.Search = &s
	}
	if err := h.record(ctx, actor, projectID, auditlog.EventTypeListCertificateRequests, meta); err != nil {
		return nil, err
	}
	return toListRes(res), nil
}

func orDefault(v *int, d int) int {
	if v == nil {
		return d
	}
	return *v
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[requestIDReq, getRes]{
		Method: http.MethodGet, Path: "/certificate-requests/{requestId}", OperationID: "getCertificateRequest", Tags: tags,
		RateLimit: route.ReadLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *requestIDReq) (*getRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.Get(ctx, actor, uuid.MustParse(req.RequestID))
			if err != nil {
				return nil, err
			}
			res := toGetRes(view)
			status := res.Status
			err = h.record(ctx, actor, view.Request.ProjectID, auditlog.EventTypeGetCertificateRequest, auditlog.GetCertificateRequestEventMetadata{
				CertificateRequestID: req.RequestID, CommonName: res.CommonName, Status: &status, SerialNumber: res.SerialNumber,
			})
			if err != nil {
				return nil, err
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[listQuery, listRes]{
		Method: http.MethodGet, Path: "/certificate-requests", OperationID: "listCertificateRequests", Tags: tags, Hidden: true,
		Description: "Deprecated: Use POST /certificate-requests/search instead.", RateLimit: route.ReadLimit, Auth: allModes,
		Middleware: []func(http.Handler) http.Handler{h.certManagerProject},
		Handler: func(ctx context.Context, req *listQuery) (*listRes, error) {
			return h.list(ctx, listFilters{offset: req.Offset, limit: req.Limit, search: req.Search, status: req.Status,
				from: req.FromDate, to: req.ToDate, profileIDs: req.ProfileIDs, sortBy: req.SortBy, sortOrder: req.SortOrder})
		},
	})

	route.Register(r, route.Route[searchReq, listRes]{
		Method: http.MethodPost, Path: "/certificate-requests/search", OperationID: "searchCertificateRequests", Tags: tags,
		Description: "Search and filter certificate requests.", RateLimit: route.ReadLimit, Auth: allModes,
		Middleware: []func(http.Handler) http.Handler{h.certManagerProject},
		Handler: func(ctx context.Context, req *searchReq) (*listRes, error) {
			b := req.Body
			return h.list(ctx, listFilters{offset: orDefault(b.Offset, 0), limit: orDefault(b.Limit, 20), search: b.Search,
				status: b.Status, from: b.FromDate, to: b.ToDate, profileIDs: b.ProfileIDs, applicationID: b.ApplicationID,
				sortBy: b.SortBy, sortOrder: b.SortOrder, metadata: b.Metadata})
		},
	})

	route.Register(r, route.Route[requestIDReq, cancelRes]{
		Method: http.MethodPost, Path: "/certificate-requests/{requestId}/cancel", OperationID: "cancelCertificateRequest", Tags: tags,
		Description: "Cancel a pending certificate request.", RateLimit: route.WriteLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *requestIDReq) (*cancelRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			res, err := h.svc.Cancel(ctx, actor, uuid.MustParse(req.RequestID))
			if err != nil {
				return nil, err
			}
			out := &cancelRes{Status: string(models.StatusFailed), Cancelled: res.Cancelled}
			var commonName *string
			if res.Request != nil {
				out.Status, out.ErrorMessage, commonName = string(res.Request.Status), res.Request.ErrorMessage, res.Request.CommonName
			}
			err = h.record(ctx, actor, res.ProjectID, auditlog.EventTypeCancelCertificateRequest, auditlog.CancelCertificateRequestEventMetadata{
				CertificateRequestID: req.RequestID, CommonName: commonName, Cancelled: res.Cancelled,
				PreviousStatus: string(res.PreviousStatus), PreviousPendingMessage: res.PreviousPendingMessage,
			})
			if err != nil {
				return nil, err
			}
			return out, nil
		},
	})
}
