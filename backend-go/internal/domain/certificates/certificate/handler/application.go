package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type assignApplicationReq struct {
	ID   string `path:"id" validate:"uuid"`
	Body struct {
		ApplicationID string `json:"applicationId" validate:"required,uuid"`
	}
}

type assignApplicationRes struct {
	Certificate Certificate `json:"certificate"`
}

func (h *Handler) registerAssignApplication(r *route.Router) {
	route.Register(r, route.Route[assignApplicationReq, assignApplicationRes]{
		Method: http.MethodPost, Path: "/{id}/application", OperationID: "assignCertificateToApplication", Tags: tags,
		Description: "Assign a certificate to an Application. Only certificates that aren't already attached to an Application can be assigned; once attached the binding cannot be moved.",
		RateLimit:   route.WriteLimit, Auth: jwtAndIdentity,
		Handler: func(ctx context.Context, req *assignApplicationReq) (*assignApplicationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			assigned, err := h.svc.AssignToApplication(ctx, actor, uuid.MustParse(req.ID), uuid.MustParse(req.Body.ApplicationID))
			if err != nil {
				return nil, err
			}
			cert, app := assigned.Certificate, assigned.Application
			err = h.recordEvent(ctx, actor, cert.ProjectID(), auditlog.EventTypeAssignCertToApplication, auditlog.AssignCertToApplicationEventMetadata{
				CertID: cert.ID().String(), Cn: cert.CommonName(), SerialNumber: cert.SerialNumber(),
				ApplicationID: app.ID.String(), ApplicationName: app.Name,
			})
			if err != nil {
				return nil, err
			}
			return &assignApplicationRes{Certificate: toCertificate(cert)}, nil
		},
	})
}
