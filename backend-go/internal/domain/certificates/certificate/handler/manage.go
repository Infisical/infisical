package handler

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/domain/certificates/certificate/service"
	"github.com/infisical/api/internal/domain/certificates/certificate/store"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/projectid"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type metadataFilter struct {
	Key   string  `json:"key" validate:"required,max=255"`
	Value *string `json:"value" validate:"omitempty,max=1020"`
}

type searchReq struct {
	Body struct {
		Offset              *int             `json:"offset" validate:"omitempty,min=0"`
		Limit               *int             `json:"limit" validate:"omitempty,min=1,max=100"`
		Search              *string          `json:"search" validate:"omitempty,max=4096"`
		CommonName          *string          `json:"commonName" validate:"omitempty,max=255"`
		Status              []string         `json:"status" validate:"omitempty,min=1,max=5,dive,oneof=active expired revoked renewed deleted"`
		ProfileIDs          []string         `json:"profileIds" validate:"omitempty,min=1,max=100,dive,uuid"`
		CaIDs               []string         `json:"caIds" validate:"omitempty,min=1,max=100,dive,uuid"`
		ApplicationIDs      []string         `json:"applicationIds" validate:"omitempty,min=1,max=100,dive,uuid"`
		EnrollmentTypes     []string         `json:"enrollmentTypes" validate:"omitempty,min=1,max=5,dive,oneof=api est acme scep microsoft-autoenrollment"`
		Source              []string         `json:"source" validate:"omitempty,min=1,max=3,dive,oneof=issued discovered imported"`
		Metadata            []metadataFilter `json:"metadata" validate:"omitempty,min=1,dive"`
		KeyAlgorithm        []string         `json:"keyAlgorithm" validate:"omitempty,min=1,max=100,dive,min=1,max=255"`
		ExcludeKeyAlgorithm []string         `json:"excludeKeyAlgorithm" validate:"omitempty,min=1,max=100,dive,min=1,max=255"`
		KeySizes            []int            `json:"keySizes" validate:"omitempty,min=1,max=100,dive,min=1"`
		SignatureAlgorithm  *string          `json:"signatureAlgorithm" validate:"omitempty,max=255"`
		ExtendedKeyUsage    *string          `json:"extendedKeyUsage" validate:"omitempty,max=255"`
		CreatedAtFrom       *string          `json:"createdAtFrom"`
		CreatedAtTo         *string          `json:"createdAtTo"`
		NotBeforeFrom       *string          `json:"notBeforeFrom"`
		NotBeforeTo         *string          `json:"notBeforeTo"`
		NotAfterFrom        *string          `json:"notAfterFrom"`
		NotAfterTo          *string          `json:"notAfterTo"`
		SortBy              *string          `json:"sortBy" validate:"omitempty,oneof=notAfter notBefore createdAt commonName keyAlgorithm status"`
		SortOrder           *string          `json:"sortOrder" validate:"omitempty,oneof=asc desc"`
	}
}

// SearchedCertificate is CertificateSearchResultSchema without friendlyName, with the current status.
type SearchedCertificate struct {
	Certificate
	// OmitFriendlyName hides the embedded friendlyName, which the search response leaves out.
	OmitFriendlyName  *struct{} `json:"friendlyName,omitempty"`
	HasPrivateKey     bool      `json:"hasPrivateKey"`
	CanRenewFromCsr   bool      `json:"canRenewFromCsr"`
	CaName            *string   `json:"caName"`
	ProfileName       *string   `json:"profileName"`
	EnrollmentType    *string   `json:"enrollmentType"`
	IsRenewedByClient bool      `json:"isRenewedByClient"`
	ApplicationName   *string   `json:"applicationName"`
}

type searchRes struct {
	Certificates []SearchedCertificate `json:"certificates"`
	TotalCount   int                   `json:"totalCount"`
}

// parseDate accepts what z.coerce.date does for the strings clients send: an ISO date or date-time.
func parseDate(value *string, field string) (*time.Time, error) {
	if value == nil {
		return nil, nil
	}
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05", "2006-01-02T15:04:05.000", "2006-01-02"} {
		if t, err := time.Parse(layout, *value); err == nil {
			return &t, nil
		}
	}
	return nil, &errutil.ValidationError{Issues: []errutil.Issue{{Code: "invalid_date", Message: "Invalid date", Path: []any{field}}}}
}

func parseUUIDs(values []string) []uuid.UUID {
	if values == nil {
		return nil
	}
	out := make([]uuid.UUID, len(values))
	for i, v := range values {
		out[i] = uuid.MustParse(v)
	}
	return out
}

func trimmedList(values []string) []string {
	if values == nil {
		return nil
	}
	out := make([]string, len(values))
	for i, v := range values {
		out[i] = strings.TrimSpace(v)
	}
	return out
}

func trimmedString(s *string) string {
	if s == nil {
		return ""
	}
	return strings.TrimSpace(*s)
}

func (r *searchReq) input(projectID string) (service.SearchInput, error) {
	b := r.Body
	in := service.SearchInput{
		ProjectID: projectID, Limit: 25, Search: trimmedString(b.Search), CommonName: trimmedString(b.CommonName),
		ProfileIDs: parseUUIDs(b.ProfileIDs), CaIDs: parseUUIDs(b.CaIDs), ApplicationIDs: parseUUIDs(b.ApplicationIDs),
		EnrollmentTypes: b.EnrollmentTypes, Sources: b.Source, KeyAlgorithms: trimmedList(b.KeyAlgorithm),
		ExcludeKeyAlgorithms: trimmedList(b.ExcludeKeyAlgorithm), KeySizes: b.KeySizes,
		SignatureAlgorithm: trimmedString(b.SignatureAlgorithm), ExtendedKeyUsage: trimmedString(b.ExtendedKeyUsage),
	}
	if b.Offset != nil {
		in.Offset = *b.Offset
	}
	if b.Limit != nil {
		in.Limit = *b.Limit
	}
	for _, s := range b.Status {
		status, _ := models.ParseStatus(s)
		in.Statuses = append(in.Statuses, status)
	}
	for _, m := range b.Metadata {
		f := store.MetadataFilter{Key: strings.TrimSpace(m.Key)}
		if m.Value != nil {
			v := strings.TrimSpace(*m.Value)
			f.Value = &v
		}
		in.Metadata = append(in.Metadata, f)
	}
	if b.SortBy != nil {
		in.SortBy = store.SortColumn(*b.SortBy)
	}
	if b.SortOrder != nil {
		in.SortOrder = *b.SortOrder
	}
	dates := []struct {
		raw   *string
		field string
		dst   **time.Time
	}{
		{b.CreatedAtFrom, "createdAtFrom", &in.CreatedFrom}, {b.CreatedAtTo, "createdAtTo", &in.CreatedTo},
		{b.NotBeforeFrom, "notBeforeFrom", &in.NotBeforeFrom}, {b.NotBeforeTo, "notBeforeTo", &in.NotBeforeTo},
		{b.NotAfterFrom, "notAfterFrom", &in.NotAfterFrom}, {b.NotAfterTo, "notAfterTo", &in.NotAfterTo},
	}
	for _, d := range dates {
		t, err := parseDate(d.raw, d.field)
		if err != nil {
			return in, err
		}
		*d.dst = t
	}
	return in, nil
}

type metadataEntry struct {
	Key   string  `json:"key" validate:"required,max=255"`
	Value *string `json:"value" validate:"omitempty,max=1020"`
}

func toMetadataEntries(entries []metadataEntry) []models.MetadataEntry {
	if entries == nil {
		return nil
	}
	out := make([]models.MetadataEntry, len(entries))
	for i, e := range entries {
		out[i] = models.MetadataEntry{Key: strings.TrimSpace(e.Key), Value: trimmedString(e.Value)}
	}
	return out
}

type updateReq struct {
	ID   string `path:"id" validate:"uuid"`
	Body struct {
		Metadata []metadataEntry `json:"metadata" validate:"omitempty,dive"`
	}
}

type updateRes struct {
	Metadata []MetadataEntry `json:"metadata"`
}

type renewalConfigReq struct {
	ID   string `path:"id" validate:"uuid"`
	Body struct {
		RenewBeforeDays   *int  `json:"renewBeforeDays" validate:"omitempty,min=1,max=30"`
		EnableAutoRenewal *bool `json:"enableAutoRenewal"`
	}
}

type renewalConfigRes struct {
	Message         string `json:"message"`
	RenewBeforeDays *int   `json:"renewBeforeDays,omitempty"`
}

func (h *Handler) certificateUpdated(ctx context.Context, actor *auth.Identity, projectID, field string) {
	h.telemetry.Record(ctx, string(telemetrymodels.EventCertificateUpdated), map[string]any{
		"orgId": actor.OrgID.String(), "projectId": projectID, "updatedField": field,
	})
}

func (h *Handler) registerManage(r *route.Router, certManagerProject func(http.Handler) http.Handler) {
	route.Register(r, route.Route[searchReq, searchRes]{
		Method: http.MethodPost, Path: "/search", OperationID: "searchCertificates", Tags: tags,
		Description: "Search and filter certificates.", RateLimit: route.ReadLimit, Auth: allModes,
		Middleware: []func(http.Handler) http.Handler{certManagerProject},
		Handler: func(ctx context.Context, req *searchReq) (*searchRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in, err := req.input(projectid.CertManager(ctx))
			if err != nil {
				return nil, err
			}
			res, err := h.svc.Search(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			out := &searchRes{Certificates: make([]SearchedCertificate, len(res.Certificates)), TotalCount: res.TotalCount}
			for i, d := range res.Certificates {
				c := toCertificate(d.Certificate)
				c.Status = string(d.Certificate.CurrentStatus(res.StatusAt))
				out.Certificates[i] = SearchedCertificate{
					Certificate: c, HasPrivateKey: d.HasPrivateKey, CanRenewFromCsr: d.CanRenewFromCsr, CaName: d.CaName,
					ProfileName: d.ProfileName, EnrollmentType: d.EnrollmentType, IsRenewedByClient: d.IsRenewedByClient,
					ApplicationName: d.ApplicationName,
				}
			}
			return out, nil
		},
	})

	route.Register(r, route.Route[updateReq, updateRes]{
		Method: http.MethodPatch, Path: "/{id}", OperationID: "updateCertificate", Tags: tags,
		Description: "Update certificate", RateLimit: route.WriteLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *updateReq) (*updateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			metadata := toMetadataEntries(req.Body.Metadata)
			changed, stored, err := h.svc.UpdateMetadata(ctx, actor, uuid.MustParse(req.ID), metadata)
			if err != nil {
				return nil, err
			}
			cert := changed.Certificate
			if metadata != nil {
				items := make([]auditlog.UpdateCertificateMetadataEventMetadataMetadataItem, len(metadata))
				for i, m := range metadata {
					items[i] = auditlog.UpdateCertificateMetadataEventMetadataMetadataItem{Key: m.Key, Value: m.Value}
				}
				err := h.recordEvent(ctx, actor, cert.ProjectID(), auditlog.EventTypeUpdateCertificateMetadata, auditlog.UpdateCertificateMetadataEventMetadata{
					CertificateID: req.ID, CommonName: cert.CommonName(), ApplicationID: idString(cert.ApplicationID()),
					ApplicationName: changed.ApplicationName, Metadata: items,
				})
				if err != nil {
					return nil, err
				}
				h.certificateUpdated(ctx, actor, cert.ProjectID(), "certificate")
			}
			res := &updateRes{Metadata: make([]MetadataEntry, len(stored))}
			for i, m := range stored {
				res.Metadata[i] = MetadataEntry{Key: m.Key, Value: m.Value}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[renewalConfigReq, renewalConfigRes]{
		Method: http.MethodPatch, Path: "/{id}/config", OperationID: "updateCertificateRenewalConfig", Tags: tags,
		RateLimit: route.WriteLimit, Auth: allModes,
		Validate: func(_ context.Context, req *renewalConfigReq) error {
			if req.Body.RenewBeforeDays != nil && req.Body.EnableAutoRenewal != nil && !*req.Body.EnableAutoRenewal {
				return errutil.Invalid("Cannot specify both renewBeforeDays and enableAutoRenewal=false")
			}
			return nil
		},
		Handler: h.updateRenewalConfig,
	})
}

func (h *Handler) updateRenewalConfig(ctx context.Context, req *renewalConfigReq) (*renewalConfigRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	id := uuid.MustParse(req.ID)
	if req.Body.EnableAutoRenewal != nil && !*req.Body.EnableAutoRenewal {
		changed, err := h.svc.DisableAutoRenewal(ctx, actor, id)
		if err != nil {
			return nil, err
		}
		cert := changed.Certificate
		err = h.recordEvent(ctx, actor, cert.ProjectID(), auditlog.EventTypeDisableCertificateRenewalConfig, auditlog.DisableCertificateRenewalConfigEventMetadata{
			CertificateID: req.ID, CommonName: cert.CommonName(), ApplicationID: idString(cert.ApplicationID()), ApplicationName: changed.ApplicationName,
		})
		if err != nil {
			return nil, err
		}
		h.certificateUpdated(ctx, actor, cert.ProjectID(), "renewal-config")
		return &renewalConfigRes{Message: "Auto-renewal disabled successfully"}, nil
	}
	if req.Body.RenewBeforeDays == nil {
		return &renewalConfigRes{Message: "No configuration changes requested"}, nil
	}
	days := *req.Body.RenewBeforeDays
	changed, err := h.svc.EnableAutoRenewal(ctx, actor, id, days)
	if err != nil {
		return nil, err
	}
	cert := changed.Certificate
	err = h.recordEvent(ctx, actor, cert.ProjectID(), auditlog.EventTypeUpdateCertificateRenewalConfig, auditlog.UpdateCertificateRenewalConfigEventMetadata{
		CertificateID: req.ID, RenewBeforeDays: strconv.Itoa(days), CommonName: cert.CommonName(),
		ApplicationID: idString(cert.ApplicationID()), ApplicationName: changed.ApplicationName,
	})
	if err != nil {
		return nil, err
	}
	h.certificateUpdated(ctx, actor, cert.ProjectID(), "renewal-config")
	return &renewalConfigRes{Message: "Certificate configuration updated successfully", RenewBeforeDays: &days}, nil
}
