package handler

import (
	"context"
	"net/http"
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

// GenericInternalCA is InternalCertificateAuthoritySchema: the CA with its settings under "configuration".
type GenericInternalCA struct {
	ID                   uuid.UUID             `json:"id"`
	ProjectID            string                `json:"projectId"`
	EnableDirectIssuance bool                  `json:"enableDirectIssuance"`
	Name                 string                `json:"name"`
	HasDeleteProtection  bool                  `json:"hasDeleteProtection"`
	Status               string                `json:"status"`
	Type                 string                `json:"type"`
	Configuration        InternalConfiguration `json:"configuration"`
}

type InternalConfiguration struct {
	Type                                  string     `json:"type"`
	FriendlyName                          string     `json:"friendlyName"`
	CommonName                            string     `json:"commonName"`
	Organization                          string     `json:"organization"`
	OU                                    string     `json:"ou"`
	Country                               string     `json:"country"`
	Province                              string     `json:"province"`
	Locality                              string     `json:"locality"`
	NotBefore                             string     `json:"notBefore"`
	NotAfter                              string     `json:"notAfter"`
	MaxPathLength                         *int       `json:"maxPathLength"`
	KeyAlgorithm                          string     `json:"keyAlgorithm"`
	KeySource                             string     `json:"keySource"`
	HsmConnectorID                        *uuid.UUID `json:"hsmConnectorId"`
	HsmKeyLabel                           *string    `json:"hsmKeyLabel"`
	AppConnectionID                       *uuid.UUID `json:"appConnectionId"`
	AppConnectionName                     *string    `json:"appConnectionName"`
	HsmConnectorName                      *string    `json:"hsmConnectorName"`
	Region                                *string    `json:"region"`
	ExternalKeyID                         *string    `json:"externalKeyId"`
	PostQuantumExternalKeyID              *string    `json:"postQuantumExternalKeyId"`
	DN                                    string     `json:"dn"`
	ParentCaID                            *uuid.UUID `json:"parentCaId"`
	SerialNumber                          *string    `json:"serialNumber"`
	ActiveCaCertID                        *uuid.UUID `json:"activeCaCertId"`
	CrlDistributionPointUrls              []string   `json:"crlDistributionPointUrls"`
	DisableManagedCrlDistributionPointUrl bool       `json:"disableManagedCrlDistributionPointUrl"`
	IsOcspEnabled                         bool       `json:"isOcspEnabled"`
	CrlValidityDays                       int        `json:"crlValidityDays"`
}

func toGenericInternalCA(v *service.View) GenericInternalCA {
	ca, in := v.CA, v.CA.Internal()
	urls := in.CrlDistributionPointUrls
	if urls == nil {
		urls = []string{}
	}
	return GenericInternalCA{
		ID: ca.ID(), ProjectID: ca.ProjectID(), EnableDirectIssuance: ca.EnableDirectIssuance(), Name: ca.Name(),
		HasDeleteProtection: ca.HasDeleteProtection(), Status: string(ca.Status()), Type: string(models.TypeInternal),
		Configuration: InternalConfiguration{
			Type: string(in.Type), FriendlyName: in.FriendlyName, CommonName: in.CommonName,
			Organization: in.Organization, OU: in.OU, Country: in.Country, Province: in.Province, Locality: in.Locality,
			NotBefore: jsDate(in.NotBefore), NotAfter: jsDate(in.NotAfter), MaxPathLength: in.MaxPathLength,
			KeyAlgorithm: in.KeyAlgorithm, KeySource: string(v.KeySource), DN: in.DN, ParentCaID: in.ParentCaID,
			SerialNumber: in.SerialNumber, ActiveCaCertID: in.ActiveCaCertID, CrlDistributionPointUrls: urls,
			DisableManagedCrlDistributionPointUrl: in.DisableManagedCrlDistributionPointUrl,
			IsOcspEnabled:                         in.IsOcspEnabled, CrlValidityDays: in.CrlValidityDays,
		},
	}
}

type (
	genericListReq struct {
		ProjectID *string `query:"projectId"`
	}
	genericIDReq struct {
		ID uuid.UUID `path:"id"`
	}
	genericCreateReq struct {
		Body struct {
			ProjectID            *string `json:"projectId"`
			Name                 string  `json:"name" validate:"required,max=255"`
			Status               string  `json:"status" validate:"required,oneof=active disabled pending-certificate" enum:"active,disabled,pending-certificate"`
			HasDeleteProtection  *bool   `json:"hasDeleteProtection"`
			EnableDirectIssuance *bool   `json:"enableDirectIssuance"`
			Configuration        struct {
				Type                                  string   `json:"type" validate:"required,oneof=root intermediate" enum:"root,intermediate"`
				FriendlyName                          *string  `json:"friendlyName" validate:"omitempty,max=255"`
				CommonName                            string   `json:"commonName"`
				Organization                          string   `json:"organization"`
				OU                                    string   `json:"ou"`
				Country                               string   `json:"country"`
				Province                              string   `json:"province"`
				Locality                              string   `json:"locality"`
				NotBefore                             *string  `json:"notBefore"`
				NotAfter                              *string  `json:"notAfter"`
				MaxPathLength                         *int     `json:"maxPathLength" validate:"omitempty,min=-1"`
				KeyAlgorithm                          *string  `json:"keyAlgorithm"`
				KeySource                             *string  `json:"keySource"`
				CrlDistributionPointUrls              []string `json:"crlDistributionPointUrls"`
				DisableManagedCrlDistributionPointUrl *bool    `json:"disableManagedCrlDistributionPointUrl"`
				IsOcspEnabled                         *bool    `json:"isOcspEnabled"`
				CrlValidityDays                       *int     `json:"crlValidityDays" validate:"omitempty,min=1,max=365"`
				ExternalKeyID                         *string  `json:"externalKeyId"`
				PostQuantumExternalKeyID              *string  `json:"postQuantumExternalKeyId"`
				AppConnectionName                     *string  `json:"appConnectionName"`
				HsmConnectorName                      *string  `json:"hsmConnectorName"`
			} `json:"configuration"`
		}
	}
	genericUpdateReq struct {
		ID   uuid.UUID `path:"id"`
		Body struct {
			Name                 *string `json:"name" validate:"omitempty,max=255"`
			Status               *string `json:"status" validate:"omitempty,oneof=active disabled pending-certificate" enum:"active,disabled,pending-certificate"`
			HasDeleteProtection  *bool   `json:"hasDeleteProtection"`
			EnableDirectIssuance *bool   `json:"enableDirectIssuance"`
			Configuration        *struct {
				CrlDistributionPointUrls              *[]string `json:"crlDistributionPointUrls"`
				DisableManagedCrlDistributionPointUrl *bool     `json:"disableManagedCrlDistributionPointUrl"`
				IsOcspEnabled                         *bool     `json:"isOcspEnabled"`
				CrlValidityDays                       *int      `json:"crlValidityDays" validate:"omitempty,min=1,max=365"`
			} `json:"configuration"`
		}
	}
	genericUpdateRes struct {
		GenericInternalCA
		CrlWarning string `json:"crlWarning,omitempty"`
	}
	genericCaIDReq struct {
		CaID uuid.UUID `path:"caId"`
	}
	genericCertByIDReq struct {
		CaID   uuid.UUID `path:"caId"`
		CertID uuid.UUID `path:"certId"`
	}
)

func notPorted(what string) error {
	return errutil.NotImplemented("%s is not available in this server yet", what)
}

// RegisterGeneric mounts /api/v1/cert-manager/ca: the quota and cross-type list routes and the internal CA routes.
func (h *Handler) RegisterGeneric(r *route.Router) {
	authed := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"PKI Certificate Authorities"}

	r.Route("/internal", func(r *route.Router) { h.registerGenericInternal(r, authed, tags) })
}

func (h *Handler) registerGenericInternal(r *route.Router, authed route.AuthSpec, tags []string) {
	route.Register(r, route.Route[genericListReq, []GenericInternalCA]{
		Method: http.MethodGet, Path: "/", OperationID: "listInternalCertificateAuthoritiesV1", Tags: tags,
		RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *genericListReq) (*[]GenericInternalCA, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if req.ProjectID == nil {
				return nil, notPorted("Resolving the organization's certificate-manager project without projectId")
			}
			views, err := h.svc.List(ctx, actor, *req.ProjectID, models.TypeInternal)
			if err != nil {
				return nil, err
			}
			out := make([]GenericInternalCA, len(views))
			for i, v := range views {
				out[i] = toGenericInternalCA(v)
			}
			return &out, nil
		},
	})

	route.Register(r, route.Route[genericIDReq, GenericInternalCA]{
		Method: http.MethodGet, Path: "/{id}", OperationID: "getInternalCertificateAuthorityV1", Tags: tags,
		RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *genericIDReq) (*GenericInternalCA, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.Find(ctx, actor, models.TypeInternal, req.ID)
			if err != nil {
				return nil, err
			}
			dn := dnOf(v.CA)
			h.record(ctx, actor, v.CA, auditlog.EventTypeGetCa, auditlog.GetCaEventMetadata{CAID: v.CA.ID().String(), Name: v.CA.Name(), Dn: &dn})
			res := toGenericInternalCA(v)
			return &res, nil
		},
	})

	route.Register(r, route.Route[genericCreateReq, GenericInternalCA]{
		Method: http.MethodPost, Path: "/", OperationID: "createInternalCertificateAuthorityV1", Tags: tags,
		RateLimit: route.WriteLimit, Auth: authed,
		Validate: func(_ context.Context, req *genericCreateReq) error {
			c := req.Body.Configuration
			if c.ExternalKeyID != nil || c.PostQuantumExternalKeyID != nil || c.AppConnectionName != nil || c.HsmConnectorName != nil {
				return errutil.Invalid("externalKeyId, postQuantumExternalKeyId, appConnectionName and hsmConnectorName are read-only and cannot be set when creating a certificate authority", "configuration")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *genericCreateReq) (*GenericInternalCA, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b, c := req.Body, req.Body.Configuration
			if b.ProjectID == nil {
				return nil, notPorted("Resolving the organization's certificate-manager project without projectId")
			}
			notBefore, err := parseOptionalCaDate(c.NotBefore, "configuration.notBefore")
			if err != nil {
				return nil, err
			}
			notAfter, err := parseOptionalCaDate(c.NotAfter, "configuration.notAfter")
			if err != nil {
				return nil, err
			}
			keyAlgorithm := x509util.KeyRSA2048
			if c.KeyAlgorithm != nil {
				keyAlgorithm = x509util.KeyAlgorithm(*c.KeyAlgorithm)
			}
			keySource := models.KeySourceInfisical
			if c.KeySource != nil {
				keySource = models.KeySource(*c.KeySource)
			}
			maxPathLength := -1
			if c.MaxPathLength != nil {
				maxPathLength = *c.MaxPathLength
			}
			in := service.CreateInternalInput{
				ProjectID: *b.ProjectID, Name: b.Name, HasDeleteProtection: b.HasDeleteProtection != nil && *b.HasDeleteProtection,
				Type: models.InternalType(c.Type), CommonName: c.CommonName, Organization: c.Organization, OU: c.OU,
				Country: c.Country, Province: c.Province, Locality: c.Locality, NotBefore: notBefore, NotAfter: notAfter,
				MaxPathLength: &maxPathLength, KeyAlgorithm: keyAlgorithm, KeySource: keySource,
				CrlDistributionPointUrls: c.CrlDistributionPointUrls,
				IsOcspEnabled:            c.IsOcspEnabled, CrlValidityDays: c.CrlValidityDays, FromGenericRoute: true,
			}
			if c.FriendlyName != nil {
				in.FriendlyName = *c.FriendlyName
			}
			if c.DisableManagedCrlDistributionPointUrl != nil {
				in.DisableManagedCrlDistributionPointUrl = *c.DisableManagedCrlDistributionPointUrl
			}
			ca, err := h.svc.CreateInternal(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			dn := dnOf(ca)
			h.record(ctx, actor, ca, auditlog.EventTypeCreateCa, auditlog.CreateCaEventMetadata{CAID: ca.ID().String(), Name: ca.Name(), Dn: &dn})
			res := toGenericInternalCA(&service.View{CA: ca, KeySource: keySource})
			return &res, nil
		},
	})

	route.Register(r, route.Route[genericUpdateReq, genericUpdateRes]{
		Method: http.MethodPatch, Path: "/{id}", OperationID: "updateInternalCertificateAuthorityV1", Tags: tags,
		RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *genericUpdateReq) (*genericUpdateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := req.Body
			in := service.UpdateInput{Name: b.Name, HasDeleteProtection: b.HasDeleteProtection}
			if b.Status != nil {
				status := models.Status(*b.Status)
				in.Status = &status
			}
			if b.EnableDirectIssuance != nil {
				required := !*b.EnableDirectIssuance
				in.RequireTemplateForIssuance = &required
			}
			if c := b.Configuration; c != nil {
				in.Revocation = models.RevocationSettings{
					DisableManagedCrlDistributionPointUrl: c.DisableManagedCrlDistributionPointUrl,
					IsOcspEnabled:                         c.IsOcspEnabled, CrlValidityDays: c.CrlValidityDays,
				}
				if c.CrlDistributionPointUrls != nil {
					in.Revocation.CrlDistributionPointUrls = *c.CrlDistributionPointUrls
					in.Revocation.SetCrlDistributionPointUrls = true
				}
			}
			updated, err := h.svc.Update(ctx, actor, models.TypeInternal, req.ID, in)
			if err != nil {
				return nil, err
			}
			ca := updated.View.CA
			dn := dnOf(ca)
			h.record(ctx, actor, ca, auditlog.EventTypeUpdateCa, auditlog.UpdateCaEventMetadata{CAID: ca.ID().String(), Name: ca.Name(), Dn: &dn, Status: string(ca.Status())})
			return &genericUpdateRes{GenericInternalCA: toGenericInternalCA(updated.View), CrlWarning: updated.CrlWarning}, nil
		},
	})

	route.Register(r, route.Route[genericIDReq, GenericInternalCA]{
		Method: http.MethodDelete, Path: "/{id}", OperationID: "deleteInternalCertificateAuthorityV1", Tags: tags,
		RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *genericIDReq) (*GenericInternalCA, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.Delete(ctx, actor, models.TypeInternal, req.ID, service.DeleteFromGenericRoute)
			if err != nil {
				return nil, err
			}
			dn, keySource := dnOf(v.CA), string(v.KeySource)
			h.record(ctx, actor, v.CA, auditlog.EventTypeDeleteCa, auditlog.DeleteCaEventMetadata{CAID: v.CA.ID().String(), Name: v.CA.Name(), Dn: &dn, KeySource: &keySource})
			res := toGenericInternalCA(v)
			return &res, nil
		},
	})

	h.registerInternalOperations(r, authed, tags, map[string]string{
		"csr": "getCaCsr", "renew": "renewCaCertificate", "certs": "getCaCertificates", "cert": "getCaCertificate",
		"sign": "signIntermediateCa", "import": "importCaCertificate", "crls": "getCaCrls", "der": "getCaCertificateDer",
	})

	route.Register(r, route.Route[genericCertByIDReq, caCertByIDRes]{
		Method: http.MethodGet, Path: "/{caId}/certificate/{certId}", OperationID: "getCaCertificateById", Tags: tags,
		Description: "Get a specific CA certificate by ID", RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *genericCertByIDReq) (*caCertByIDRes, error) {
			_, c, err := h.svc.CertByIDPublic(ctx, req.CaID, req.CertID)
			if err != nil {
				return nil, err
			}
			res := toCaCertByIDRes(c)
			return &res, nil
		},
	})

	route.Register(r, route.Route[genericCaIDReq, regenerateCrlRes]{
		Method: http.MethodPost, Path: "/{caId}/crls/regenerate", OperationID: "regenerateCaCrl", Tags: tags,
		Description: "Regenerate the CRL of an internal CA and return it", RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *genericCaIDReq) (*regenerateCrlRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			rebuilt, err := h.svc.RegenerateCrl(ctx, actor, req.CaID)
			if err != nil {
				return nil, err
			}
			return &regenerateCrlRes{Crl: toRegeneratedCrl(rebuilt)}, nil
		},
	})

	for _, u := range []struct{ method, path, op, what string }{
		{http.MethodPost, "/{caId}/certificate", "generateCaCertificate", "Generating a CA certificate"},
		{http.MethodPut, "/{caId}/cross-signed-certificate", "importCaCrossSignedCertificate", "Importing a cross-signed CA certificate"},
		{http.MethodGet, "/{caId}/cross-signed-certificate", "getCaCrossSignedCertificate", "Reading a cross-signed CA certificate"},
		{http.MethodDelete, "/{caId}/cross-signed-certificate", "deleteCaCrossSignedCertificate", "Deleting a cross-signed CA certificate"},
		{http.MethodPost, "/{caId}/install-certificate-venafi", "installCaCertificateVenafi", "Installing a Venafi-signed CA certificate"},
		{http.MethodPost, "/{caId}/install-certificate-adcs", "installCaCertificateAdcs", "Installing an ADCS-signed CA certificate"},
		{http.MethodPost, "/{caId}/install-certificate-microsoft-adcs", "installCaCertificateAdcsNative", "Installing a Microsoft ADCS-signed CA certificate"},
		{http.MethodPost, "/{caId}/signing-config", "createCaSigningConfig", "CA signing configuration"},
		{http.MethodGet, "/{caId}/signing-config", "getCaSigningConfig", "CA signing configuration"},
		{http.MethodPatch, "/{caId}/signing-config", "updateCaSigningConfig", "CA signing configuration"},
		{http.MethodGet, "/{caId}/auto-renewal", "getCaAutoRenewalConfig", "CA auto-renewal"},
		{http.MethodPatch, "/{caId}/auto-renewal", "updateCaAutoRenewalConfig", "CA auto-renewal"},
	} {
		limit := route.WriteLimit
		if u.method == http.MethodGet {
			limit = route.ReadLimit
		}
		what := u.what
		route.Register(r, route.Route[genericCaIDReq, route.Empty]{
			Method: u.method, Path: u.path, OperationID: u.op, Tags: tags, RateLimit: limit, Auth: authed,
			Handler: func(context.Context, *genericCaIDReq) (*route.Empty, error) { return nil, notPorted(what) },
		})
	}
}

type caCertByIDRes struct {
	Certificate      string     `json:"certificate"`
	CertificateChain string     `json:"certificateChain"`
	SerialNumber     string     `json:"serialNumber"`
	CertID           string     `json:"certId"`
	NotBefore        string     `json:"notBefore"`
	NotAfter         string     `json:"notAfter"`
	MaxPathLength    *int       `json:"maxPathLength,omitempty"`
	ParentCaID       *uuid.UUID `json:"parentCaId,omitempty"`
}

func toCaCertByIDRes(c *service.CertDetail) caCertByIDRes {
	return caCertByIDRes{
		Certificate: c.Certificate, CertificateChain: c.CertificateChain, SerialNumber: c.SerialNumber, CertID: c.CertID.String(),
		NotBefore: c.NotBefore.UTC().Format(time.RFC3339), NotAfter: c.NotAfter.UTC().Format(time.RFC3339),
		MaxPathLength: c.MaxPathLength, ParentCaID: c.ParentCaID,
	}
}

type regeneratedCrl struct {
	ID         uuid.UUID `json:"id"`
	Crl        string    `json:"crl"`
	ThisUpdate string    `json:"thisUpdate"`
	NextUpdate string    `json:"nextUpdate"`
	CrlNumber  int64     `json:"crlNumber"`
}

type regenerateCrlRes struct {
	Crl regeneratedCrl `json:"crl"`
}

func toRegeneratedCrl(r *service.RebuiltCrl) regeneratedCrl {
	out := regeneratedCrl{ID: r.Crl.ID, Crl: r.PEM, ThisUpdate: jsDate(r.Crl.ThisUpdate), NextUpdate: jsDate(r.Crl.NextUpdate), CrlNumber: r.Crl.CrlNumber}
	return out
}
