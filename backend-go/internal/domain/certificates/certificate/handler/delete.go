package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/certificates/certificate/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const deleteDescription = "Delete a certificate and its private key. Its details stay in the inventory with a deleted status. Deleting a certificate does not revoke it. If a deletion approval policy in the certificate's Application covers its profile, the endpoint returns HTTP 202 and the certificate isn't deleted until the approval request is approved."

type deleteRes struct {
	Certificate Certificate `json:"certificate"`
}

func (h *Handler) registerDelete(r *route.Router) {
	route.Register(r, route.Route[byIDReq, deleteRes]{
		Method: http.MethodDelete, Path: "/{id}", OperationID: "deleteCertificate", Tags: tags,
		Description: deleteDescription, RateLimit: route.WriteLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *byIDReq) (*deleteRes, error) {
			return h.delete(ctx, req.lookup())
		},
	})
}

func (h *Handler) registerDeprecatedDelete(r *route.Router) {
	route.Register(r, route.Route[bySerialReq, deleteRes]{
		Method: http.MethodDelete, Path: "/{serialNumber}", Tags: tags,
		Description: deleteDescription, RateLimit: route.WriteLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *bySerialReq) (*deleteRes, error) {
			return h.delete(ctx, req.lookup())
		},
	})
}

func (h *Handler) delete(ctx context.Context, lookup service.Lookup) (*deleteRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	deleted, err := h.svc.Delete(ctx, actor, lookup)
	if err != nil {
		return nil, err
	}
	r := deleted.Certificate.Record()
	source := "issued"
	if r.Source != nil {
		source = *r.Source
	}
	err = h.recordEvent(ctx, actor, r.ProjectID, auditlog.EventTypeDeleteCert, auditlog.DeleteCertEventMetadata{
		CertID: r.ID.String(), Cn: r.CommonName, FriendlyName: &r.FriendlyName, SerialNumber: r.SerialNumber,
		NotAfter: r.NotAfter.UTC().Format("2006-01-02T15:04:05.000Z"), Source: source, StatusAtDeletion: string(deleted.StatusAtDeletion),
		ApplicationID: idString(r.ApplicationID), ApplicationName: deleted.ApplicationName,
	})
	if err != nil {
		return nil, err
	}
	h.telemetry.Record(ctx, string(telemetrymodels.EventCertificateDeleted), map[string]any{
		"orgId": actor.OrgID.String(), "projectId": r.ProjectID,
	})
	return &deleteRes{Certificate: toCertificate(deleted.Certificate)}, nil
}
