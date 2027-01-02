package handler

import (
	"context"
	"net/http"
	"strings"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	crossSignedCertPEMMaxLength      = 100_000
	crossSignedCertChainPEMMaxLength = 500_000
)

type importCrossSignedReq struct {
	CaID uuid.UUID `path:"caId"`
	Body struct {
		Certificate      *string `json:"certificate"`
		CertificateChain *string `json:"certificateChain"`
	}
}

type crossSignedMetadata struct {
	CaID         uuid.UUID `json:"caId"`
	Issuer       string    `json:"issuer"`
	SerialNumber string    `json:"serialNumber"`
	NotBefore    string    `json:"notBefore"`
	NotAfter     string    `json:"notAfter"`
}

type crossSignedCert struct {
	CaID             uuid.UUID `json:"caId"`
	Certificate      string    `json:"certificate"`
	CertificateChain string    `json:"certificateChain"`
	Issuer           string    `json:"issuer"`
	SerialNumber     string    `json:"serialNumber"`
	NotBefore        string    `json:"notBefore"`
	NotAfter         string    `json:"notAfter"`
}

type crossSignedRes struct {
	CrossSignedCertificate crossSignedCert `json:"crossSignedCertificate"`
}

type maybeCrossSignedRes struct {
	CrossSignedCertificate *crossSignedCert `json:"crossSignedCertificate"`
}

type deletedCrossSignedRes struct {
	CrossSignedCertificate crossSignedMetadata `json:"crossSignedCertificate"`
}

func toCrossSignedCert(c *service.CrossSigned) crossSignedCert {
	return crossSignedCert{
		CaID: c.CaID, Certificate: c.Certificate, CertificateChain: c.CertificateChain, Issuer: c.Issuer,
		SerialNumber: c.SerialNumber, NotBefore: jsDate(&c.NotBefore), NotAfter: jsDate(&c.NotAfter),
	}
}

func jsLength(s string) int { return len(utf16.Encode([]rune(s))) }

func (h *Handler) registerCrossSigned(r *route.Router, authed route.AuthSpec, tags []string) {
	route.Register(r, route.Route[importCrossSignedReq, crossSignedRes]{
		Method: http.MethodPut, Path: "/{caId}/cross-signed-certificate", OperationID: "importCaCrossSignedCertificate", Tags: tags,
		Description: "Import or replace the cross-signed certificate of an internal CA. Certificates the CA and its internal sub-CAs issue afterwards carry it in their chain. An intermediate CA signed through sign-intermediate gets the CA's own chain without it. Certificates already issued keep their chain.",
		RateLimit:   route.WriteLimit, Auth: authed,
		Validate: func(_ context.Context, req *importCrossSignedReq) error {
			var issues []errutil.Issue
			if c := req.Body.Certificate; c == nil {
				issues = append(issues, errutil.Required("string", "certificate"))
			} else if *c = strings.TrimSpace(*c); jsLength(*c) < 1 {
				issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, "", "certificate"))
			} else if jsLength(*c) > crossSignedCertPEMMaxLength {
				issues = append(issues, errutil.TooBig(errutil.SizeString, crossSignedCertPEMMaxLength, "", "certificate"))
			}
			if c := req.Body.CertificateChain; c == nil {
				issues = append(issues, errutil.Required("string", "certificateChain"))
			} else if *c = strings.TrimSpace(*c); jsLength(*c) > crossSignedCertChainPEMMaxLength {
				issues = append(issues, errutil.TooBig(errutil.SizeString, crossSignedCertChainPEMMaxLength, "", "certificateChain"))
			}
			if len(issues) > 0 {
				return &errutil.ValidationError{Issues: issues}
			}
			return nil
		},
		Handler: func(ctx context.Context, req *importCrossSignedReq) (*crossSignedRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			out, err := h.svc.ImportCrossSigned(ctx, actor, req.CaID, service.ImportCrossSignedInput{
				Certificate: *req.Body.Certificate, CertificateChain: *req.Body.CertificateChain,
			})
			if err != nil {
				return nil, err
			}
			c := out.CrossSigned
			h.record(ctx, actor, out.CA, auditlog.EventTypeImportCaCrossSignedCert, auditlog.ImportCaCrossSignedCertEventMetadata{
				CAID: out.CA.ID().String(), CAName: out.CA.Name(), Issuer: c.Issuer, SerialNumber: c.SerialNumber,
				NotAfter: jsDate(&c.NotAfter), ReplacedSerialNumber: out.ReplacedSerialNumber,
			})
			return &crossSignedRes{CrossSignedCertificate: toCrossSignedCert(&c)}, nil
		},
	})

	route.Register(r, route.Route[genericCaIDReq, maybeCrossSignedRes]{
		Method: http.MethodGet, Path: "/{caId}/cross-signed-certificate", OperationID: "getCaCrossSignedCertificate", Tags: tags,
		Description: "Get the cross-signed certificate of an internal CA. `crossSignedCertificate` is null when the CA has none.",
		RateLimit:   route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *genericCaIDReq) (*maybeCrossSignedRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			_, c, err := h.svc.GetCrossSigned(ctx, actor, req.CaID)
			if err != nil {
				return nil, err
			}
			if c == nil {
				return &maybeCrossSignedRes{}, nil
			}
			wire := toCrossSignedCert(c)
			return &maybeCrossSignedRes{CrossSignedCertificate: &wire}, nil
		},
	})

	route.Register(r, route.Route[genericCaIDReq, deletedCrossSignedRes]{
		Method: http.MethodDelete, Path: "/{caId}/cross-signed-certificate", OperationID: "deleteCaCrossSignedCertificate", Tags: tags,
		Description: "Remove the cross-signed certificate of an internal CA. Certificates issued afterwards no longer carry it. Certificates already issued keep their chain.",
		RateLimit:   route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *genericCaIDReq) (*deletedCrossSignedRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ca, c, err := h.svc.DeleteCrossSigned(ctx, actor, req.CaID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, ca, auditlog.EventTypeDeleteCaCrossSignedCert, auditlog.DeleteCaCrossSignedCertEventMetadata{
				CAID: ca.ID().String(), CAName: ca.Name(), Issuer: c.Issuer, SerialNumber: c.SerialNumber, NotAfter: jsDate(&c.NotAfter),
			})
			return &deletedCrossSignedRes{CrossSignedCertificate: crossSignedMetadata{
				CaID: c.CaID, Issuer: c.Issuer, SerialNumber: c.SerialNumber, NotBefore: jsDate(&c.NotBefore), NotAfter: jsDate(&c.NotAfter),
			}}, nil
		},
	})
}
