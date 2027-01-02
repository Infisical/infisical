package handler

import (
	"context"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/domain/certificates/pkisync/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	previewDefaultLimit = 100
	metadataValueMax    = 1020
)

type metadataFilterInput struct {
	Key   string  `json:"key" validate:"max=255"`
	Value *string `json:"value"`
}

type filtersInput struct {
	ProfileIDs          []string              `json:"profileIds" validate:"max=20,dive,uuid"`
	CertificateOrderIDs []string              `json:"certificateOrderIds" validate:"max=10000,dive,uuid"`
	Metadata            []metadataFilterInput `json:"metadata" validate:"max=20,dive"`
}

func uuids(raw []string) []uuid.UUID {
	if raw == nil {
		return nil
	}
	out := make([]uuid.UUID, 0, len(raw))
	for _, s := range raw {
		out = append(out, uuid.MustParse(s))
	}
	return out
}

// toModel trims metadata as the TS schema does; ids were validated by the route.
func (f *filtersInput) toModel() (*models.Filters, error) {
	if f == nil {
		return nil, nil //nolint:nilnil // no filters
	}
	out := &models.Filters{ProfileIDs: uuids(f.ProfileIDs), CertificateOrderIDs: uuids(f.CertificateOrderIDs)}
	if f.Metadata != nil {
		out.Metadata = make([]models.MetadataFilter, 0, len(f.Metadata))
		for i, m := range f.Metadata {
			key := strings.TrimSpace(m.Key)
			if key == "" {
				return nil, errutil.Invalid("Metadata filter key cannot be empty", "filters", "metadata", i, "key")
			}
			entry := models.MetadataFilter{Key: key}
			if m.Value != nil {
				value := strings.TrimSpace(*m.Value)
				if len([]rune(value)) > metadataValueMax {
					return nil, errutil.Invalid("String must contain at most 1020 character(s)", "filters", "metadata", i, "value")
				}
				entry.Value = &value
			}
			out.Metadata = append(out.Metadata, entry)
		}
	}
	return out, nil
}

func optionalUUID(raw *string) *uuid.UUID {
	if raw == nil || *raw == "" {
		return nil
	}
	id := uuid.MustParse(*raw)
	return &id
}

func validateScope(syncID, applicationID *string) error {
	if (syncID != nil && *syncID != "") == (applicationID != nil && *applicationID != "") {
		return errutil.Invalid("Provide either pkiSyncId or applicationId.")
	}
	return nil
}

type previewReq struct {
	Body struct {
		PkiSyncID     *string       `json:"pkiSyncId" validate:"omitempty,uuid" doc:"The ID of the PKI sync whose filters to preview."`
		ApplicationID *string       `json:"applicationId" validate:"omitempty,uuid" doc:"The ID of the Application to preview the filters in."`
		Filters       *filtersInput `json:"filters"`
		Offset        *int          `json:"offset" validate:"omitempty,min=0"`
		Limit         *int          `json:"limit" validate:"omitempty,min=1,max=500"`
	}
}

type certificateRef struct {
	ID           string    `json:"id"`
	CommonName   string    `json:"commonName"`
	SerialNumber string    `json:"serialNumber"`
	NotAfter     time.Time `json:"notAfter"`
	OrderID      string    `json:"orderId"`
	ProfileName  *string   `json:"profileName"`
}

type unlinkRef struct {
	ID         string  `json:"id"`
	CommonName string  `json:"commonName"`
	AltNames   *string `json:"altNames"`
}

type previewRes struct {
	MatchedCount               int              `json:"matchedCount"`
	Certificates               []certificateRef `json:"certificates"`
	ToUnlink                   []unlinkRef      `json:"toUnlink"`
	ToUnlinkAtDestinationCount int              `json:"toUnlinkAtDestinationCount"`
	WillRemoveFromDestination  bool             `json:"willRemoveFromDestination"`
}

func (h *Handler) previewFilters(ctx context.Context, req *previewReq) (*previewRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	filters, err := req.Body.Filters.toModel()
	if err != nil {
		return nil, err
	}
	in := service.PreviewInput{
		SyncID: optionalUUID(req.Body.PkiSyncID), ApplicationID: optionalUUID(req.Body.ApplicationID), Filters: filters,
		Limit: previewDefaultLimit,
	}
	if req.Body.Offset != nil {
		in.Offset = *req.Body.Offset
	}
	if req.Body.Limit != nil {
		in.Limit = *req.Body.Limit
	}
	preview, err := h.svc.PreviewFilters(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	out := &previewRes{
		MatchedCount: preview.MatchedCount, Certificates: make([]certificateRef, 0, len(preview.Certificates)),
		ToUnlink: make([]unlinkRef, 0, len(preview.ToUnlink)), ToUnlinkAtDestinationCount: preview.ToUnlinkAtDestinationCount,
		WillRemoveFromDestination: preview.WillRemoveFromDestination,
	}
	for _, c := range preview.Certificates {
		out.Certificates = append(out.Certificates, certificateRef{
			ID: c.ID.String(), CommonName: c.CommonName, SerialNumber: c.SerialNumber, NotAfter: c.NotAfter,
			OrderID: c.OrderID.String(), ProfileName: c.ProfileName,
		})
	}
	for _, c := range preview.ToUnlink {
		out.ToUnlink = append(out.ToUnlink, unlinkRef{ID: c.ID.String(), CommonName: c.CommonName, AltNames: c.AltNames})
	}
	return out, nil
}

type orderSearchReq struct {
	Body struct {
		PkiSyncID           *string  `json:"pkiSyncId" validate:"omitempty,uuid"`
		ApplicationID       *string  `json:"applicationId" validate:"omitempty,uuid"`
		CertificateOrderIDs []string `json:"certificateOrderIds" validate:"required,max=200,dive,uuid"`
	}
}

type certificateOrder struct {
	CertificateOrderID string  `json:"certificateOrderId"`
	CommonName         string  `json:"commonName"`
	AltNames           *string `json:"altNames"`
}

type orderSearchRes struct {
	Orders []certificateOrder `json:"orders"`
}

func (h *Handler) searchCertificateOrders(ctx context.Context, req *orderSearchReq) (*orderSearchRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	orders, err := h.svc.SearchCertificateOrders(ctx, actor, service.OrderSearchInput{
		SyncID: optionalUUID(req.Body.PkiSyncID), ApplicationID: optionalUUID(req.Body.ApplicationID),
		CertificateOrderIDs: uuids(req.Body.CertificateOrderIDs),
	})
	if err != nil {
		return nil, err
	}
	out := &orderSearchRes{Orders: make([]certificateOrder, 0, len(orders))}
	for _, o := range orders {
		out.Orders = append(out.Orders, certificateOrder{CertificateOrderID: o.OrderID.String(), CommonName: o.CommonName, AltNames: o.AltNames})
	}
	return out, nil
}

type certificateIDsReq struct {
	PkiSyncID string `path:"pkiSyncId" validate:"uuid"`
	Body      struct {
		CertificateIDs []string `json:"certificateIds" validate:"required,max=100,dive,uuid"`
	}
}

func validateCertificateIDs(_ context.Context, req *certificateIDsReq) error {
	if len(req.Body.CertificateIDs) == 0 {
		return errutil.Invalid("At least one certificate ID is required", "certificateIds")
	}
	return nil
}

type addedCertificate struct {
	ID              string     `json:"id"`
	PkiSyncID       string     `json:"pkiSyncId"`
	CertificateID   string     `json:"certificateId"`
	SyncStatus      *string    `json:"syncStatus"`
	LastSyncMessage *string    `json:"lastSyncMessage"`
	LastSyncedAt    *time.Time `json:"lastSyncedAt"`
	CreatedAt       time.Time  `json:"createdAt"`
	UpdatedAt       time.Time  `json:"updatedAt"`
}

type addCertificatesRes struct {
	AddedCertificates []addedCertificate `json:"addedCertificates"`
}

func (h *Handler) addCertificates(ctx context.Context, req *certificateIDsReq) (*addCertificatesRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	links, err := h.svc.AddCertificates(ctx, actor, uuid.MustParse(req.PkiSyncID), uuids(req.Body.CertificateIDs))
	if err != nil {
		return nil, err
	}
	out := &addCertificatesRes{AddedCertificates: make([]addedCertificate, 0, len(links))}
	for _, l := range links {
		out.AddedCertificates = append(out.AddedCertificates, addedCertificate{
			ID: l.ID.String(), PkiSyncID: l.SyncID.String(), CertificateID: l.CertificateID.String(), SyncStatus: l.SyncStatus,
			LastSyncMessage: l.LastSyncMessage, LastSyncedAt: l.LastSyncedAt, CreatedAt: l.CreatedAt, UpdatedAt: l.UpdatedAt,
		})
	}
	return out, nil
}

type removeCertificatesRes struct {
	RemovedCount int `json:"removedCount"`
}

func (h *Handler) removeCertificates(ctx context.Context, req *certificateIDsReq) (*removeCertificatesRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	count, err := h.svc.RemoveCertificates(ctx, actor, uuid.MustParse(req.PkiSyncID), uuids(req.Body.CertificateIDs))
	if err != nil {
		return nil, err
	}
	return &removeCertificatesRes{RemovedCount: count}, nil
}
