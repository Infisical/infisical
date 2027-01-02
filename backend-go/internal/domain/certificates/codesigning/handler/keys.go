package handler

import (
	"context"
	"encoding/base64"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/httpx/route"
)

type publicKeyRes struct {
	PublicKey string `json:"publicKey"`
	Algorithm string `json:"algorithm"`
}

type exportCertificateRes struct {
	CertificatePem string `json:"certificatePem"`
	SerialNumber   string `json:"serialNumber"`
	SignerName     string `json:"signerName"`
}

func (h *Handler) registerKeys(r *route.Router) {
	route.Register(r, route.Route[signerPath, publicKeyRes]{
		Method: http.MethodGet, Path: "/{signerId}/public-key",
		OperationID: "getSignerPublicKey", Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *signerPath) (*publicKeyRes, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			key, err := h.svc.PublicKey(ctx, actor, uuid.MustParse(req.SignerID))
			if err != nil {
				return nil, err
			}
			signer := key.Signer
			err = h.audit.Record(ctx, actor, AuditEvent{Type: AuditGetPublicKey, ProjectID: signer.ProjectID(), SignerID: signer.ID(), Name: signer.Name()})
			if err != nil {
				return nil, err
			}
			return &publicKeyRes{PublicKey: base64.StdEncoding.EncodeToString(key.DER), Algorithm: key.Algorithm}, nil
		},
	})

	route.Register(r, route.Route[signerPath, exportCertificateRes]{
		Method: http.MethodGet, Path: "/{signerId}/certificate",
		OperationID: "exportSignerCertificate", Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *signerPath) (*exportCertificateRes, error) {
			actor, _, err := h.actor(ctx, nil)
			if err != nil {
				return nil, err
			}
			exported, err := h.svc.ExportCertificate(ctx, actor, uuid.MustParse(req.SignerID))
			if err != nil {
				return nil, err
			}
			signer := exported.Signer
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditExportCert, ProjectID: signer.ProjectID(), SignerID: signer.ID(), Name: signer.Name(), SerialNumber: exported.SerialNumber,
			})
			if err != nil {
				return nil, err
			}
			return &exportCertificateRes{CertificatePem: exported.PEM, SerialNumber: exported.SerialNumber, SignerName: signer.Name()}, nil
		},
	})
}
