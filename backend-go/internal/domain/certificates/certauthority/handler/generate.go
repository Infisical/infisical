package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

type generateCertReq struct {
	CaID uuid.UUID `path:"caId"`
	Body struct {
		NotBefore     string  `json:"notBefore" validate:"required" doc:"The date and time when the CA certificate becomes valid in YYYY-MM-DDTHH:mm:ss.sssZ format."`
		NotAfter      string  `json:"notAfter" validate:"required" doc:"The date and time when the CA certificate expires in YYYY-MM-DDTHH:mm:ss.sssZ format."`
		MaxPathLength *int    `json:"maxPathLength" validate:"omitempty,min=-1" doc:"The maximum number of intermediate CAs that may follow this CA in the certificate / CA chain. A maxPathLength of -1 implies no path limit on the chain."`
		ParentCaID    *string `json:"parentCaId" doc:"Parent CA ID for intermediate certificate generation"`
	}
}

type generateCertRes struct {
	Certificate      string `json:"certificate"`
	CertificateChain string `json:"certificateChain"`
	SerialNumber     string `json:"serialNumber"`
	CertID           string `json:"certId"`
}

func (h *Handler) registerGenerateCert(r *route.Router, authed route.AuthSpec, tags []string) {
	route.Register(r, route.Route[generateCertReq, generateCertRes]{
		Method: http.MethodPost, Path: "/{caId}/certificate", OperationID: "generateCaCertificate", Tags: tags,
		Description: "Generate certificate for a Certificate Authority", RateLimit: route.WriteLimit, Auth: authed,
		Validate: func(_ context.Context, req *generateCertReq) error {
			if p := req.Body.ParentCaID; p != nil {
				if *p = strings.TrimSpace(*p); !validate.IsUUID(*p) {
					return &errutil.ValidationError{Issues: []errutil.Issue{errutil.InvalidString("uuid", "parentCaId")}}
				}
			}
			return nil
		},
		Handler: func(ctx context.Context, req *generateCertReq) (*generateCertRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			notBefore, err := parseCaDate(req.Body.NotBefore, "notBefore")
			if err != nil {
				return nil, err
			}
			notAfter, err := parseCaDate(req.Body.NotAfter, "notAfter")
			if err != nil {
				return nil, err
			}
			in := service.GenerateCertInput{NotBefore: notBefore, NotAfter: notAfter, MaxPathLength: -1}
			if req.Body.MaxPathLength != nil {
				in.MaxPathLength = *req.Body.MaxPathLength
			}
			var out *service.GeneratedCert
			var parentCaID *string
			if req.Body.ParentCaID != nil {
				parentID, err := uuid.Parse(*req.Body.ParentCaID)
				if err != nil {
					return nil, errutil.Invalid("Invalid uuid", "parentCaId")
				}
				parentCaID = req.Body.ParentCaID
				out, err = h.svc.GenerateIntermediateCert(ctx, actor, req.CaID, parentID, in)
				if err != nil {
					return nil, err
				}
			} else if out, err = h.svc.GenerateRootCert(ctx, actor, req.CaID, in); err != nil {
				return nil, err
			}
			h.record(ctx, actor, out.CA, auditlog.EventTypeGenerateCaCertificate, auditlog.GenerateCaCertificateEventMetadata{
				CAID: out.CA.ID().String(), Dn: dnOf(out.CA), SerialNumber: out.SerialNumber, ParentCAID: parentCaID,
			})
			return &generateCertRes{
				Certificate: strings.TrimSpace(out.Certificate), CertificateChain: strings.TrimSpace(out.CertificateChain),
				SerialNumber: out.SerialNumber, CertID: out.CertID.String(),
			}, nil
		},
	})
}
