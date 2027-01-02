package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/x509util"
)

type (
	caIDReq struct {
		CaID uuid.UUID `path:"caId" doc:"The ID of the CA."`
	}
	caRes struct {
		CA InternalCA `json:"ca"`
	}

	legacyCreateReq struct {
		Body struct {
			ProjectSlug                string  `json:"projectSlug" validate:"required" doc:"Slug of the project to create the CA in."`
			Type                       string  `json:"type" validate:"required,oneof=root intermediate" enum:"root,intermediate" doc:"The type of CA to create."`
			FriendlyName               *string `json:"friendlyName" validate:"omitempty,max=255" doc:"A friendly name for the CA."`
			CommonName                 string  `json:"commonName" doc:"The common name (CN) for the CA."`
			Organization               string  `json:"organization" doc:"The organization (O) for the CA."`
			OU                         string  `json:"ou" doc:"The organization unit (OU) for the CA."`
			Country                    string  `json:"country" doc:"The country name (C) for the CA."`
			Province                   string  `json:"province" doc:"The state of province name for the CA."`
			Locality                   string  `json:"locality" doc:"The locality name for the CA."`
			NotBefore                  *string `json:"notBefore" doc:"The date and time when the CA becomes valid in YYYY-MM-DDTHH:mm:ss.sssZ format."`
			NotAfter                   *string `json:"notAfter" doc:"The date and time when the CA expires in YYYY-MM-DDTHH:mm:ss.sssZ format."`
			MaxPathLength              *int    `json:"maxPathLength" validate:"omitempty,min=-1" doc:"The maximum number of intermediate CAs that may follow this CA in the certificate chain."`
			KeyAlgorithm               *string `json:"keyAlgorithm" doc:"The type of public key algorithm and size, in bits, of the key pair for the CA."`
			RequireTemplateForIssuance *bool   `json:"requireTemplateForIssuance" doc:"Whether or not certificates for this CA can only be issued through certificate templates."`
		}
	}

	legacyUpdateReq struct {
		CaID uuid.UUID `path:"caId" doc:"The ID of the CA to update."`
		Body struct {
			RequireTemplateForIssuance *bool `json:"requireTemplateForIssuance" doc:"Whether or not certificates for this CA can only be issued through certificate templates."`
		}
	}

	csrRes struct {
		CSR string `json:"csr"`
	}

	renewReq struct {
		CaID uuid.UUID `path:"caId" doc:"The ID of the CA to renew the CA certificate for."`
		Body struct {
			Type     string `json:"type" validate:"required,oneof=existing" enum:"existing" doc:"The type of behavior to use for the renewal operation."`
			NotAfter string `json:"notAfter" validate:"required" doc:"The expiry date and time for the renewed CA certificate in YYYY-MM-DDTHH:mm:ss.sssZ format."`
		}
	}
	certRes struct {
		Certificate      string `json:"certificate"`
		CertificateChain string `json:"certificateChain"`
		SerialNumber     string `json:"serialNumber"`
	}
	versionedCert struct {
		Certificate      string `json:"certificate"`
		CertificateChain string `json:"certificateChain"`
		SerialNumber     string `json:"serialNumber"`
		Version          int    `json:"version"`
	}

	signIntermediateReq struct {
		CaID uuid.UUID `path:"caId" doc:"The ID of the CA to sign the intermediate certificate with."`
		Body struct {
			CSR           string  `json:"csr" validate:"required" doc:"The PEM-encoded CSR to sign with the CA."`
			NotBefore     *string `json:"notBefore" doc:"The date and time when the intermediate CA becomes valid in YYYY-MM-DDTHH:mm:ss.sssZ format."`
			NotAfter      string  `json:"notAfter" validate:"required" doc:"The date and time when the intermediate CA expires in YYYY-MM-DDTHH:mm:ss.sssZ format."`
			MaxPathLength *int    `json:"maxPathLength" validate:"omitempty,min=-1" doc:"The maximum number of intermediate CAs that may follow this CA in the certificate chain."`
		}
	}
	signIntermediateRes struct {
		Certificate          string `json:"certificate"`
		CertificateChain     string `json:"certificateChain"`
		IssuingCaCertificate string `json:"issuingCaCertificate"`
		SerialNumber         string `json:"serialNumber"`
	}

	importReq struct {
		CaID uuid.UUID `path:"caId" doc:"The ID of the CA to import the certificate for."`
		Body struct {
			Certificate      string `json:"certificate" doc:"The certificate body to import."`
			CertificateChain string `json:"certificateChain" doc:"The certificate chain to import."`
		}
	}
	importRes struct {
		Message string `json:"message"`
		CaID    string `json:"caId"`
	}

	derReq struct {
		CaID     uuid.UUID `path:"caId"`
		CaCertID uuid.UUID `path:"caCertId"`
	}

	crlView struct {
		ID         uuid.UUID `json:"id"`
		Crl        string    `json:"crl"`
		ThisUpdate time.Time `json:"thisUpdate"`
		NextUpdate time.Time `json:"nextUpdate"`
		CrlNumber  *int64    `json:"crlNumber"`
	}
)

// RegisterLegacy mounts /api/v1/pki/ca, the internal-CA routes that predate the generic CA API.
func (h *Handler) RegisterLegacy(r *route.Router) {
	authed := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"PKI Certificate Authorities"}

	route.Register(r, route.Route[legacyCreateReq, caRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createCertificateAuthorityV1", Summary: "Create CA",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authed,
		Validate: func(_ context.Context, req *legacyCreateReq) error {
			b := req.Body
			if b.CommonName == "" && b.Organization == "" && b.OU == "" && b.Country == "" && b.Province == "" && b.Locality == "" {
				return errutil.Invalid("At least one of the fields commonName, organization, ou, country, province, or locality must be non-empty")
			}
			if b.NotBefore != nil && b.NotAfter == nil {
				return errutil.Invalid("NotBefore is set but notAfter date is missing")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *legacyCreateReq) (*caRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := req.Body
			notBefore, err := parseOptionalCaDate(b.NotBefore, "notBefore")
			if err != nil {
				return nil, err
			}
			notAfter, err := parseOptionalCaDate(b.NotAfter, "notAfter")
			if err != nil {
				return nil, err
			}
			keyAlgorithm := x509util.KeyRSA2048
			if b.KeyAlgorithm != nil {
				keyAlgorithm = x509util.KeyAlgorithm(*b.KeyAlgorithm)
			}
			maxPathLength := -1
			if b.MaxPathLength != nil {
				maxPathLength = *b.MaxPathLength
			}
			in := service.CreateInternalInput{
				ProjectSlug: b.ProjectSlug, Type: models.InternalType(b.Type),
				CommonName: b.CommonName, Organization: b.Organization, OU: b.OU, Country: b.Country,
				Province: b.Province, Locality: b.Locality, NotBefore: notBefore, NotAfter: notAfter,
				MaxPathLength: &maxPathLength, KeyAlgorithm: keyAlgorithm, KeySource: models.KeySourceInfisical,
			}
			if b.FriendlyName != nil {
				in.FriendlyName = *b.FriendlyName
			}
			ca, err := h.svc.CreateInternal(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			dn := dnOf(ca)
			h.record(ctx, actor, ca, auditlog.EventTypeCreateCa, auditlog.CreateCaEventMetadata{CAID: ca.ID().String(), Name: ca.Name(), Dn: &dn})
			return &caRes{CA: toInternalCA(ca)}, nil
		},
	})

	route.Register(r, route.Route[caIDReq, caRes]{
		Method: http.MethodGet, Path: "/{caId}", OperationID: "getCertificateAuthorityV1", Summary: "Get CA",
		Tags: tags, RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *caIDReq) (*caRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ca, err := h.svc.GetInternal(ctx, actor, req.CaID)
			if err != nil {
				return nil, err
			}
			dn := dnOf(ca)
			h.record(ctx, actor, ca, auditlog.EventTypeGetCa, auditlog.GetCaEventMetadata{CAID: ca.ID().String(), Name: ca.Name(), Dn: &dn})
			return &caRes{CA: toInternalCA(ca)}, nil
		},
	})

	route.Register(r, route.Route[legacyUpdateReq, caRes]{
		Method: http.MethodPatch, Path: "/{caId}", OperationID: "updateCertificateAuthorityV1", Summary: "Update CA",
		Tags: tags, RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *legacyUpdateReq) (*caRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			updated, err := h.svc.Update(ctx, actor, models.TypeInternal, req.CaID, service.UpdateInput{RequireTemplateForIssuance: req.Body.RequireTemplateForIssuance})
			if err != nil {
				return nil, err
			}
			ca := updated.View.CA
			dn := dnOf(ca)
			h.record(ctx, actor, ca, auditlog.EventTypeUpdateCa, auditlog.UpdateCaEventMetadata{CAID: ca.ID().String(), Name: ca.Name(), Dn: &dn, Status: string(ca.Status())})
			return &caRes{CA: toInternalCA(ca)}, nil
		},
	})

	route.Register(r, route.Route[caIDReq, caRes]{
		Method: http.MethodDelete, Path: "/{caId}", OperationID: "deleteCertificateAuthorityV1", Summary: "Delete CA",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *caIDReq) (*caRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.Delete(ctx, actor, models.TypeInternal, req.CaID, service.DeleteFromLegacyRoute)
			if err != nil {
				return nil, err
			}
			ca := view.CA
			dn := dnOf(ca)
			keySource := string(view.KeySource)
			h.record(ctx, actor, ca, auditlog.EventTypeDeleteCa, auditlog.DeleteCaEventMetadata{CAID: ca.ID().String(), Name: ca.Name(), Dn: &dn, KeySource: &keySource})
			return &caRes{CA: toInternalCA(ca)}, nil
		},
	})

	h.registerInternalOperations(r, authed, tags, map[string]string{
		"csr": "getCertificateAuthorityCsr", "renew": "renewCertificateAuthority", "certs": "listCertificateAuthorityCertificates",
		"cert": "getCertificateAuthorityCertificate", "sign": "signIntermediateCertificateAuthority",
		"import": "importCertificateAuthorityCertificate", "crls": "listCertificateAuthorityCrls", "der": "getCertificateAuthorityDerCertificate",
	})
	route.Register(r, route.Route[caIDReq, route.Empty]{
		Method: http.MethodPost, Path: "/{caId}/issue-certificate", OperationID: "issueCertificateFromAuthority",
		Summary: "Issue certificate from CA", Tags: tags, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(context.Context, *caIDReq) (*route.Empty, error) {
			return nil, errutil.NotImplemented("Issuing certificates directly from a CA is not available in this server yet")
		},
	})
	route.Register(r, route.Route[caIDReq, route.Empty]{
		Method: http.MethodPost, Path: "/{caId}/sign-certificate", OperationID: "signCertificateFromAuthority",
		Summary: "Sign certificate from CA", Tags: tags, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(context.Context, *caIDReq) (*route.Empty, error) {
			return nil, errutil.NotImplemented("Signing certificates directly from a CA is not available in this server yet")
		},
	})
	route.Register(r, route.Route[caIDReq, caTemplatesRes]{
		Method: http.MethodGet, Path: "/{caId}/certificate-templates", OperationID: "listCertificateAuthorityTemplates",
		Summary: "Get list of certificate templates for the CA", Tags: tags, RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *caIDReq) (*caTemplatesRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ca, templates, err := h.svc.ListTemplates(ctx, actor, req.CaID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, ca, auditlog.EventTypeGetCaCertificateTemplates, auditlog.GetCaCertificateTemplatesEventMetadata{CAID: ca.ID().String(), Dn: dnOf(ca)})
			out := caTemplatesRes{CertificateTemplates: make([]certificateTemplateWire, 0, len(templates))}
			for i := range templates {
				out.CertificateTemplates = append(out.CertificateTemplates, toCertificateTemplateWire(&templates[i]))
			}
			return &out, nil
		},
	})

}

// registerInternalOperations declares the internal-CA operations that the legacy and generic APIs share under different operation IDs.
func (h *Handler) registerInternalOperations(r *route.Router, authed route.AuthSpec, tags []string, ops map[string]string) {
	route.Register(r, route.Route[derReq, derCertificate]{
		Method: http.MethodGet, Path: "/{caId}/certificates/{caCertId}/der", OperationID: ops["der"],
		Summary: "Get DER-encoded certificate of CA", Tags: tags, RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *derReq) (*derCertificate, error) {
			der, err := h.svc.CertDER(ctx, req.CaID, req.CaCertID)
			if err != nil {
				return nil, err
			}
			out := derCertificate(der)
			return &out, nil
		},
	})

	route.Register(r, route.Route[caIDReq, csrRes]{
		Method: http.MethodGet, Path: "/{caId}/csr", OperationID: ops["csr"], Summary: "Get CA CSR",
		Tags: tags, RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *caIDReq) (*csrRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			csr, err := h.svc.CSR(ctx, actor, req.CaID, nil)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, csr.CA, auditlog.EventTypeGetCaCsr, auditlog.GetCaCsrEventMetadata{CAID: csr.CA.ID().String(), Dn: dnOf(csr.CA)})
			return &csrRes{CSR: csr.CSR}, nil
		},
	})

	route.Register(r, route.Route[renewReq, certRes]{
		Method: http.MethodPost, Path: "/{caId}/renew", OperationID: ops["renew"], Summary: "Perform CA certificate renewal",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *renewReq) (*certRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			notAfter, err := parseCaDate(req.Body.NotAfter, "notAfter")
			if err != nil {
				return nil, err
			}
			renewed, err := h.svc.Renew(ctx, actor, req.CaID, notAfter)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, renewed.CA, auditlog.EventTypeRenewCa, auditlog.RenewCaEventMetadata{CAID: renewed.CA.ID().String(), Dn: dnOf(renewed.CA)})
			return &certRes{Certificate: renewed.Certificate, CertificateChain: renewed.CertificateChain, SerialNumber: renewed.SerialNumber}, nil
		},
	})

	route.Register(r, route.Route[caIDReq, []versionedCert]{
		Method: http.MethodGet, Path: "/{caId}/ca-certificates", OperationID: ops["certs"],
		Summary: "Get list of past and current CA certificates for a CA", Tags: tags, RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *caIDReq) (*[]versionedCert, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ca, certs, err := h.svc.ListCerts(ctx, actor, req.CaID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, ca, auditlog.EventTypeGetCaCerts, auditlog.GetCaCertsEventMetadata{CAID: ca.ID().String(), Dn: dnOf(ca)})
			out := make([]versionedCert, len(certs))
			for i, c := range certs {
				out[i] = versionedCert{Certificate: c.Certificate, CertificateChain: c.CertificateChain, SerialNumber: c.SerialNumber, Version: c.Version}
			}
			return &out, nil
		},
	})

	route.Register(r, route.Route[caIDReq, certRes]{
		Method: http.MethodGet, Path: "/{caId}/certificate", OperationID: ops["cert"],
		Summary: "Get current CA cert and cert chain of a CA", Tags: tags, RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *caIDReq) (*certRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ca, cert, err := h.svc.ActiveCert(ctx, actor, req.CaID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, ca, auditlog.EventTypeGetCaCert, auditlog.GetCaCertEventMetadata{CAID: ca.ID().String(), Dn: dnOf(ca)})
			return &certRes{Certificate: cert.Certificate, CertificateChain: cert.CertificateChain, SerialNumber: cert.SerialNumber}, nil
		},
	})

	route.Register(r, route.Route[signIntermediateReq, signIntermediateRes]{
		Method: http.MethodPost, Path: "/{caId}/sign-intermediate", OperationID: ops["sign"],
		Summary: "Create intermediate CA certificate from parent CA", Tags: tags, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *signIntermediateReq) (*signIntermediateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			notBefore, err := parseOptionalCaDate(req.Body.NotBefore, "notBefore")
			if err != nil {
				return nil, err
			}
			notAfter, err := parseCaDate(req.Body.NotAfter, "notAfter")
			if err != nil {
				return nil, err
			}
			maxPathLength := -1
			if req.Body.MaxPathLength != nil {
				maxPathLength = *req.Body.MaxPathLength
			}
			signed, err := h.svc.SignIntermediate(ctx, actor, req.CaID, service.SignIntermediateInput{
				CSR: strings.TrimSpace(req.Body.CSR), NotBefore: notBefore, NotAfter: notAfter, MaxPathLength: maxPathLength,
			})
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, signed.CA, auditlog.EventTypeSignIntermediate, auditlog.SignIntermediateEventMetadata{CAID: signed.CA.ID().String(), Dn: dnOf(signed.CA), SerialNumber: signed.SerialNumber})
			return &signIntermediateRes{
				Certificate: signed.Certificate, CertificateChain: signed.CertificateChain,
				IssuingCaCertificate: signed.IssuingCaCertificate, SerialNumber: signed.SerialNumber,
			}, nil
		},
	})

	route.Register(r, route.Route[importReq, importRes]{
		Method: http.MethodPost, Path: "/{caId}/import-certificate", OperationID: ops["import"],
		Summary: "Import certificate and chain to CA", Tags: tags, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *importReq) (*importRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ca, err := h.svc.Import(ctx, actor, req.CaID, service.ImportInput{
				Certificate: strings.TrimSpace(req.Body.Certificate), CertificateChain: strings.TrimSpace(req.Body.CertificateChain),
			})
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, ca, auditlog.EventTypeImportCaCert, auditlog.ImportCaCertEventMetadata{CAID: ca.ID().String(), Dn: dnOf(ca)})
			return &importRes{Message: "Successfully imported certificate to CA", CaID: req.CaID.String()}, nil
		},
	})

	route.Register(r, route.Route[caIDReq, []crlView]{
		Method: http.MethodGet, Path: "/{caId}/crls", OperationID: ops["crls"],
		Summary: "Get list of CRLs of the CA", Tags: tags, RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *caIDReq) (*[]crlView, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ca, crls, err := h.svc.ListCrls(ctx, actor, req.CaID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, ca, auditlog.EventTypeGetCaCrls, auditlog.GetCaCrlsEventMetadata{CAID: ca.ID().String(), Dn: dnOf(ca)})
			out := make([]crlView, len(crls))
			for i, c := range crls {
				out[i] = crlView{ID: c.ID, Crl: c.Crl, ThisUpdate: c.ThisUpdate, NextUpdate: c.NextUpdate, CrlNumber: c.CrlNumber}
			}
			return &out, nil
		},
	})
}

type crlIDReq struct {
	CrlID uuid.UUID `path:"crlId" doc:"The ID of the certificate revocation list (CRL) to get."`
}

// RegisterCrl mounts /api/v1/cert-manager/crl, the public CRL distribution point.
func (h *Handler) RegisterCrl(r *route.Router) {
	tags := []string{"PKI Certificate Authorities"}
	download := func(ctx context.Context, req *crlIDReq) (*derCrl, error) {
		der, err := h.svc.CrlDER(ctx, req.CrlID)
		if err != nil {
			return nil, err
		}
		out := derCrl(der)
		return &out, nil
	}
	route.Register(r, route.Route[crlIDReq, derCrl]{
		Method: http.MethodGet, Path: "/{crlId}", Summary: "Get CRL in DER format (deprecated)", Tags: tags,
		RateLimit: route.ReadLimit, Handler: download,
	})
	route.Register(r, route.Route[crlIDReq, derCrl]{
		Method: http.MethodGet, Path: "/{crlId}/der", OperationID: "getCrlDer", Summary: "Get CRL in DER format",
		Tags: tags, RateLimit: route.ReadLimit, Handler: download,
	})
}

// certificateTemplateWire is CertificateTemplatesSchema.
type certificateTemplateWire struct {
	ID                     uuid.UUID  `json:"id"`
	CaID                   uuid.UUID  `json:"caId"`
	PkiCollectionID        *uuid.UUID `json:"pkiCollectionId"`
	Name                   string     `json:"name"`
	CommonName             string     `json:"commonName"`
	SubjectAlternativeName string     `json:"subjectAlternativeName"`
	TTL                    string     `json:"ttl"`
	CreatedAt              time.Time  `json:"createdAt"`
	UpdatedAt              time.Time  `json:"updatedAt"`
	KeyUsages              []string   `json:"keyUsages"`
	ExtendedKeyUsages      []string   `json:"extendedKeyUsages"`
}

type caTemplatesRes struct {
	CertificateTemplates []certificateTemplateWire `json:"certificateTemplates"`
}

func toCertificateTemplateWire(t *service.CertificateTemplate) certificateTemplateWire {
	return certificateTemplateWire{
		ID: t.ID, CaID: t.CaID, PkiCollectionID: t.PkiCollectionID, Name: t.Name, CommonName: t.CommonName,
		SubjectAlternativeName: t.SubjectAlternativeName, TTL: t.TTL, CreatedAt: t.CreatedAt, UpdatedAt: t.UpdatedAt,
		KeyUsages: t.KeyUsages, ExtendedKeyUsages: t.ExtendedKeyUsages,
	}
}
