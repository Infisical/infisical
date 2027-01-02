// Package handler declares the certificate profile routes. They are served under /api/v1/cert-manager and, without
// operation IDs, under the older /api/v1/pki prefix.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificateprofile/models"
	"github.com/infisical/api/internal/domain/certificates/certificateprofile/service"
	cmihandler "github.com/infisical/api/internal/domain/certificates/certmanagerinstance/handler"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, projectID string, event auditlog.Event) error
}

type Handler struct {
	svc      *service.Service
	projects cmihandler.Resolver
	audit    AuditLog
}

func New(svc *service.Service, projects cmihandler.Resolver, audit AuditLog) *Handler {
	return &Handler{svc: svc, projects: projects, audit: audit}
}

// Profile is the stored profile wire shape.
type Profile struct {
	ID                  uuid.UUID       `json:"id"`
	ProjectID           string          `json:"projectId"`
	CAID                *uuid.UUID      `json:"caId"`
	CertificatePolicyID uuid.UUID       `json:"certificatePolicyId"`
	Slug                string          `json:"slug"`
	Description         *string         `json:"description"`
	EnrollmentType      string          `json:"enrollmentType"`
	ESTConfigID         *uuid.UUID      `json:"estConfigId"`
	APIConfigID         *uuid.UUID      `json:"apiConfigId"`
	CreatedAt           time.Time       `json:"createdAt"`
	UpdatedAt           time.Time       `json:"updatedAt"`
	ACMEConfigID        *uuid.UUID      `json:"acmeConfigId"`
	IssuerType          string          `json:"issuerType"`
	ExternalConfigs     json.RawMessage `json:"externalConfigs"`
	Defaults            json.RawMessage `json:"defaults"`
	SCEPConfigID        *uuid.UUID      `json:"scepConfigId"`
}

func profileOf(p *models.Profile) Profile {
	return Profile{
		ID: p.ID(), ProjectID: p.ProjectID(), CAID: p.CAID(), CertificatePolicyID: p.PolicyID(), Slug: p.Slug(),
		Description: p.Description(), EnrollmentType: string(p.EnrollmentType()), ESTConfigID: p.ESTConfigID(),
		APIConfigID: p.APIConfigID(), CreatedAt: p.CreatedAt(), UpdatedAt: p.UpdatedAt(), ACMEConfigID: p.ACMEConfigID(),
		IssuerType: string(p.IssuerType()), ExternalConfigs: p.ExternalConfigs(), Defaults: p.Defaults(), SCEPConfigID: p.SCEPConfigID(),
	}
}

type caRes struct {
	ID            uuid.UUID `json:"id"`
	ProjectID     *string   `json:"projectId,omitempty"`
	Status        string    `json:"status"`
	Name          string    `json:"name"`
	IsExternal    bool      `json:"isExternal"`
	ExternalType  *string   `json:"externalType,omitempty"`
	ProductNameID *string   `json:"productNameId,omitempty"`
	KeyAlgorithm  *string   `json:"keyAlgorithm"`
}

type policyRes struct {
	ID          uuid.UUID `json:"id"`
	ProjectID   string    `json:"projectId"`
	Name        string    `json:"name"`
	Description string    `json:"description,omitempty"`
}

type estRes struct {
	ID                           uuid.UUID `json:"id"`
	DisableBootstrapCAValidation bool      `json:"disableBootstrapCaValidation"`
	CAChain                      string    `json:"caChain"`
}

type apiRes struct {
	ID              uuid.UUID `json:"id"`
	AutoRenew       bool      `json:"autoRenew"`
	RenewBeforeDays int       `json:"renewBeforeDays,omitempty"`
}

type acmeRes struct {
	ID                           uuid.UUID `json:"id"`
	DirectoryURL                 string    `json:"directoryUrl"`
	SkipDNSOwnershipVerification bool      `json:"skipDnsOwnershipVerification"`
	SkipEABBinding               bool      `json:"skipEabBinding"`
}

type scepRes struct {
	ID                            uuid.UUID `json:"id"`
	SCEPEndpointURL               string    `json:"scepEndpointUrl"`
	RACertificatePEM              string    `json:"raCertificatePem"`
	RACertExpiresAt               time.Time `json:"raCertExpiresAt"`
	IncludeCACertInResponse       bool      `json:"includeCaCertInResponse"`
	AllowCertBasedRenewal         bool      `json:"allowCertBasedRenewal"`
	ChallengeType                 string    `json:"challengeType"`
	ChallengeEndpointURL          string    `json:"challengeEndpointUrl,omitempty"`
	DynamicChallengeExpiryMinutes *int      `json:"dynamicChallengeExpiryMinutes,omitempty"`
	DynamicChallengeMaxPending    *int      `json:"dynamicChallengeMaxPending,omitempty"`
}

// DetailedProfile is a profile with the CA, policy and enrollment configuration it references.
type DetailedProfile struct {
	Profile
	CertificateAuthority *caRes     `json:"certificateAuthority,omitempty"`
	CertificatePolicy    *policyRes `json:"certificatePolicy,omitempty"`
	ESTConfig            *estRes    `json:"estConfig,omitempty"`
	APIConfig            *apiRes    `json:"apiConfig,omitempty"`
	ACMEConfig           *acmeRes   `json:"acmeConfig,omitempty"`
	SCEPConfig           *scepRes   `json:"scepConfig,omitempty"`
}

func detailedOf(v *service.View) DetailedProfile {
	out := DetailedProfile{Profile: profileOf(v.Profile)}
	if ca := v.CA; ca != nil {
		out.CertificateAuthority = &caRes{
			ID: ca.ID, ProjectID: &ca.ProjectID, Status: ca.Status, Name: ca.Name, IsExternal: ca.IsExternal,
			ExternalType: ca.ExternalType, ProductNameID: ca.ProductNameID, KeyAlgorithm: ca.KeyAlgorithm,
		}
	}
	if p := v.Policy; p != nil {
		out.CertificatePolicy = &policyRes{ID: p.ID, ProjectID: p.ProjectID, Name: p.Name}
		if p.Description != nil {
			out.CertificatePolicy.Description = *p.Description
		}
	}
	if c := v.EST; c != nil {
		out.ESTConfig = &estRes{ID: c.ID, DisableBootstrapCAValidation: c.DisableBootstrapCAValidation, CAChain: v.ESTCAChain}
	}
	if c := v.API; c != nil {
		out.APIConfig = &apiRes{ID: c.ID, AutoRenew: c.AutoRenew}
		if c.RenewBeforeDays != nil {
			out.APIConfig.RenewBeforeDays = *c.RenewBeforeDays
		}
	}
	if c := v.ACME; c != nil {
		out.ACMEConfig = &acmeRes{
			ID: c.ID, DirectoryURL: v.ACMEDirectoryURL, SkipDNSOwnershipVerification: c.SkipDNSOwnershipVerification, SkipEABBinding: c.SkipEABBinding,
		}
	}
	if c := v.SCEP; c != nil {
		out.SCEPConfig = &scepRes{
			ID: c.ID, SCEPEndpointURL: v.SCEPEndpointURL, RACertificatePEM: c.RACertificatePEM, RACertExpiresAt: c.RACertExpiresAt,
			IncludeCACertInResponse: c.IncludeCACertInResponse, AllowCertBasedRenewal: c.AllowCertBasedRenewal,
			ChallengeType: string(c.ChallengeType), ChallengeEndpointURL: v.SCEPChallengeURL,
		}
		if c.IsDynamic() {
			out.SCEPConfig.DynamicChallengeExpiryMinutes = c.DynamicChallengeExpiryMinutes
			out.SCEPConfig.DynamicChallengeMaxPending = c.DynamicChallengeMaxPending
		}
	}
	return out
}

type listReq struct {
	Offset         int     `query:"offset" default:"0" validate:"min=0"`
	Limit          int     `query:"limit" default:"20" validate:"min=1,max=100"`
	Search         *string `query:"search"`
	EnrollmentType *string `query:"enrollmentType" validate:"omitempty,oneof=api est acme scep" enum:"api,est,acme,scep"`
	IssuerType     *string `query:"issuerType" validate:"omitempty,oneof=ca self-signed" enum:"ca,self-signed"`
	CAID           *string `query:"caId" validate:"omitempty,uuid"`
	ApplicationID  *string `query:"applicationId" validate:"omitempty,uuid"`
	ProjectID      *string `query:"projectId" validate:"omitempty,uuid" hidden:"true"`
}

type listRes struct {
	CertificateProfiles []DetailedProfile `json:"certificateProfiles"`
	TotalCount          int               `json:"totalCount"`
}

type projectMetadata struct {
	ProjectID string `json:"projectId"`
}

func optionalUUID(s *string) *uuid.UUID {
	if s == nil {
		return nil
	}
	id := uuid.MustParse(*s)
	return &id
}

type idReq struct {
	ID string `path:"id" validate:"uuid"`
}

type slugReq struct {
	Slug      string  `path:"slug" validate:"min=1"`
	ProjectID *string `query:"projectId" hidden:"true"`
}

type profileRes struct {
	CertificateProfile Profile `json:"certificateProfile"`
}

type detailedRes struct {
	CertificateProfile DetailedProfile `json:"certificateProfile"`
}

type profileMetadata struct {
	CertificateProfileID uuid.UUID `json:"certificateProfileId"`
	Name                 string    `json:"name"`
}

var (
	tags      = []string{"PKI Certificate Profiles"}
	authModes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

// Register mounts the routes with their operation IDs.
func (h *Handler) Register(r *route.Router) { h.register(r, true) }

// RegisterDeprecated mounts the same routes for the /api/v1/pki prefix, which has no operation IDs.
func (h *Handler) RegisterDeprecated(r *route.Router) { h.register(r, false) }

func (h *Handler) register(r *route.Router, withOperationIDs bool) {
	op := func(id string) string {
		if withOperationIDs {
			return id
		}
		return ""
	}

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/certificate-profiles", OperationID: op("listCertificateProfiles"),
		Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := cmihandler.ActiveProject(ctx, h.projects, actor, deref(req.ProjectID))
			if err != nil {
				return nil, err
			}
			views, total, err := h.svc.List(ctx, actor, service.ListInput{
				ProjectID: projectID, Offset: req.Offset, Limit: req.Limit, Search: deref(req.Search),
				EnrollmentType: models.EnrollmentType(deref(req.EnrollmentType)), IssuerType: models.IssuerType(deref(req.IssuerType)),
				CAID: optionalUUID(req.CAID), ApplicationID: optionalUUID(req.ApplicationID),
			})
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, projectID, auditlog.Event{
				Type: auditlog.EventTypeListCertificateProfiles, Metadata: projectMetadata{ProjectID: projectID},
			}); err != nil {
				return nil, err
			}
			out := make([]DetailedProfile, len(views))
			for i, v := range views {
				out[i] = detailedOf(v)
				if out[i].CertificateAuthority != nil {
					out[i].CertificateAuthority.ProjectID = nil
				}
			}
			return &listRes{CertificateProfiles: out, TotalCount: total}, nil
		},
	})

	route.Register(r, route.Route[idReq, detailedRes]{
		Method: http.MethodGet, Path: "/certificate-profiles/{id}", OperationID: op("getCertificateProfile"),
		Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *idReq) (*detailedRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.Get(ctx, actor, uuid.MustParse(req.ID))
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, v.Profile.ProjectID(), auditlog.Event{
				Type: auditlog.EventTypeGetCertificateProfile, Metadata: profileMetadata{CertificateProfileID: v.Profile.ID(), Name: v.Profile.Slug()},
			}); err != nil {
				return nil, err
			}
			return &detailedRes{CertificateProfile: detailedOf(v)}, nil
		},
	})

	route.Register(r, route.Route[slugReq, profileRes]{
		Method: http.MethodGet, Path: "/certificate-profiles/slug/{slug}", OperationID: op("getCertificateProfileBySlug"),
		Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *slugReq) (*profileRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := cmihandler.ActiveProject(ctx, h.projects, actor, deref(req.ProjectID))
			if err != nil {
				return nil, err
			}
			p, err := h.svc.GetBySlug(ctx, actor, projectID, req.Slug)
			if err != nil {
				return nil, err
			}
			return &profileRes{CertificateProfile: profileOf(p)}, nil
		},
	})

	route.Register(r, route.Route[idReq, profileRes]{
		Method: http.MethodDelete, Path: "/certificate-profiles/{id}", OperationID: op("deleteCertificateProfile"),
		Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *idReq) (*profileRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			p, err := h.svc.Delete(ctx, actor, uuid.MustParse(req.ID))
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, p.ProjectID(), auditlog.Event{
				Type: auditlog.EventTypeDeleteCertificateProfile, Metadata: profileMetadata{CertificateProfileID: p.ID(), Name: p.Slug()},
			}); err != nil {
				return nil, err
			}
			return &profileRes{CertificateProfile: profileOf(p)}, nil
		},
	})
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
