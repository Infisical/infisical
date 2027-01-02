// Package handler serves the external CA routes: CRUD per provider type under /api/v1/cert-manager/ca/<type>,
// the deprecated /api/v1/pki/ca/<type> aliases, and the CA quota.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/netip"
	"net/url"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/domain/certificates/externalca/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// ActiveProject resolves the Certificate Manager project a request acts on, as the TS
// inject-cert-manager-project-id plugin does.
type ActiveProject interface {
	Resolve(ctx context.Context, actor *auth.Identity, explicitProjectID, cookieProjectID string) (string, error)
}

type AuditEventType string

const (
	AuditList   AuditEventType = "get-certificate-authorities"
	AuditGet    AuditEventType = "get-certificate-authority"
	AuditCreate AuditEventType = "create-certificate-authority"
	AuditUpdate AuditEventType = "update-certificate-authority"
	AuditDelete AuditEventType = "delete-certificate-authority"
	// AuditAzureADCSTemplates records a template listing; Amount is how many were returned.
	AuditAzureADCSTemplates AuditEventType = "get-azure-ad-templates"
)

// AuditEvent is one CA audit log entry. Only the fields of its Type are recorded.
type AuditEvent struct {
	Type                AuditEventType
	ProjectID           string
	CAIDs               []string
	CAID                uuid.UUID
	Name                string
	Status              string
	HasDeleteProtection bool
	Amount              int
}

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, event *AuditEvent) error
}

type Handler struct {
	svc      *service.Service
	projects ActiveProject
	audit    AuditLog
}

func New(svc *service.Service, projects ActiveProject, audit AuditLog) *Handler {
	return &Handler{svc: svc, projects: projects, audit: audit}
}

const activeProjectCookiePrefix = "infisical-cm-active-project-"

func (h *Handler) activeProject(ctx context.Context, actor *auth.Identity, explicit *string) (string, error) {
	named := ""
	if explicit != nil {
		named = *explicit
	}
	fromCookie := ""
	if cookie, err := route.Request(ctx).Cookie(activeProjectCookiePrefix + actor.OrgID.String()); err == nil {
		fromCookie = cookie.Value
	}
	return h.projects.Resolve(ctx, actor, named, fromCookie)
}

type listReq struct {
	ProjectID *string `query:"projectId" validate:"omitempty,uuid"`
}

type idReq struct {
	ID uuid.UUID `path:"id"`
}

type createReq struct {
	Body struct {
		Name                string          `json:"name"`
		ProjectID           *string         `json:"projectId" validate:"omitempty,uuid"`
		Status              string          `json:"status" validate:"required,oneof=active disabled pending-certificate"`
		HasDeleteProtection *bool           `json:"hasDeleteProtection"`
		Configuration       json.RawMessage `json:"configuration" validate:"required"`
	}
}

type updateReq struct {
	ID   uuid.UUID `path:"id"`
	Body struct {
		Name                *string         `json:"name"`
		Status              *string         `json:"status" validate:"omitempty,oneof=active disabled pending-certificate"`
		HasDeleteProtection *bool           `json:"hasDeleteProtection"`
		Configuration       json.RawMessage `json:"configuration"`
	}
}

// RegisterType mounts the CRUD routes of one provider type (certificate-authority-endpoints.ts).
func (h *Handler) RegisterType(typ models.Type) func(r *route.Router) {
	return func(r *route.Router) {
		authModes := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
		tags := []string{"PKI Certificate Authorities"}
		op := typ.OperationName()

		route.Register(r, route.Route[listReq, []certificateAuthority]{
			Method: http.MethodGet, Path: "/", OperationID: "list" + op + "CertificateAuthoritiesV1",
			Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
			Handler: func(ctx context.Context, req *listReq) (*[]certificateAuthority, error) {
				actor, err := auth.IdentityFromContext(ctx)
				if err != nil {
					return nil, err
				}
				projectID, err := h.activeProject(ctx, actor, req.ProjectID)
				if err != nil {
					return nil, err
				}
				cas, err := h.svc.List(ctx, actor, projectID, typ)
				if err != nil {
					return nil, err
				}
				out := make([]certificateAuthority, 0, len(cas))
				ids := make([]string, 0, len(cas))
				for _, ca := range cas {
					out = append(out, toCertificateAuthority(ca))
					ids = append(ids, ca.ID().String())
				}
				if err := h.audit.Record(ctx, actor, &AuditEvent{Type: AuditList, ProjectID: projectID, CAIDs: ids}); err != nil {
					return nil, err
				}
				return &out, nil
			},
		})

		route.Register(r, route.Route[idReq, certificateAuthority]{
			Method: http.MethodGet, Path: "/{id}", OperationID: "get" + op + "CertificateAuthorityV1",
			Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
			Handler: func(ctx context.Context, req *idReq) (*certificateAuthority, error) {
				actor, err := h.actorWithProject(ctx)
				if err != nil {
					return nil, err
				}
				ca, err := h.svc.Get(ctx, actor, typ, req.ID)
				if err != nil {
					return nil, err
				}
				return h.respond(ctx, actor, AuditGet, ca)
			},
		})

		route.Register(r, route.Route[createReq, certificateAuthority]{
			Method: http.MethodPost, Path: "/", OperationID: "create" + op + "CertificateAuthorityV1",
			Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
			Handler: func(ctx context.Context, req *createReq) (*certificateAuthority, error) {
				actor, err := auth.IdentityFromContext(ctx)
				if err != nil {
					return nil, err
				}
				if err := models.ValidateName(req.Body.Name); err != nil {
					return nil, errutil.Invalid(err.Error(), "name")
				}
				in := service.CreateInput{
					Type: typ, Name: req.Body.Name, Status: models.Status(req.Body.Status),
					HasDeleteProtection: req.Body.HasDeleteProtection != nil && *req.Body.HasDeleteProtection,
				}
				if in.Configuration, err = parseConfiguration(typ, req.Body.Configuration); err != nil {
					return nil, err
				}
				if in.ProjectID, err = h.activeProject(ctx, actor, req.Body.ProjectID); err != nil {
					return nil, err
				}
				ca, err := h.svc.Create(ctx, actor, &in)
				if err != nil {
					return nil, err
				}
				return h.respond(ctx, actor, AuditCreate, ca)
			},
		})

		route.Register(r, route.Route[updateReq, certificateAuthority]{
			Method: http.MethodPatch, Path: "/{id}", OperationID: "update" + op + "CertificateAuthorityV1",
			Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
			Handler: func(ctx context.Context, req *updateReq) (*certificateAuthority, error) {
				actor, err := h.actorWithProject(ctx)
				if err != nil {
					return nil, err
				}
				if req.Body.Name != nil {
					if err := models.ValidateName(*req.Body.Name); err != nil {
						return nil, errutil.Invalid(err.Error(), "name")
					}
				}
				in := service.UpdateInput{ID: req.ID, Type: typ, Changes: models.Changes{
					Name: req.Body.Name, HasDeleteProtection: req.Body.HasDeleteProtection,
				}}
				if req.Body.Status != nil {
					status := models.Status(*req.Body.Status)
					in.Changes.Status = &status
				}
				if len(req.Body.Configuration) > 0 && string(req.Body.Configuration) != "null" {
					if in.Configuration, err = parseConfiguration(typ, req.Body.Configuration); err != nil {
						return nil, err
					}
				}
				ca, err := h.svc.Update(ctx, actor, &in)
				if err != nil {
					return nil, err
				}
				return h.respond(ctx, actor, AuditUpdate, ca)
			},
		})

		switch typ {
		case models.TypeADCS:
			h.registerTemplates(r, typ, "getAdcsTemplates")
		case models.TypeAzureADCS:
			h.registerTemplates(r, typ, "getAzureAdcsTemplates")
		case models.TypeACME, models.TypeAWSPCA, models.TypeDigiCert, models.TypeAWSACMPublicCA, models.TypeVenafiTPP,
			models.TypeGoDaddy, models.TypeGCPCAS, models.TypeZeroSSL:
		}

		route.Register(r, route.Route[idReq, certificateAuthority]{
			Method: http.MethodDelete, Path: "/{id}", OperationID: "delete" + op + "CertificateAuthorityV1",
			Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
			Handler: func(ctx context.Context, req *idReq) (*certificateAuthority, error) {
				actor, err := h.actorWithProject(ctx)
				if err != nil {
					return nil, err
				}
				ca, err := h.svc.Delete(ctx, actor, typ, req.ID)
				if err != nil {
					return nil, err
				}
				return h.respond(ctx, actor, AuditDelete, ca)
			},
		})
	}
}

// actorWithProject runs the active-project check that the TS plugin applies to every Certificate Manager route,
// even those that find the project from the CA.
func (h *Handler) actorWithProject(ctx context.Context) (*auth.Identity, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := h.activeProject(ctx, actor, nil); err != nil {
		return nil, err
	}
	return actor, nil
}

func (h *Handler) respond(ctx context.Context, actor *auth.Identity, event AuditEventType, ca *models.CertificateAuthority) (*certificateAuthority, error) {
	if err := h.audit.Record(ctx, actor, &AuditEvent{
		Type: event, ProjectID: ca.ProjectID(), CAID: ca.ID(), Name: ca.Name(), Status: string(ca.Status()),
		HasDeleteProtection: ca.HasDeleteProtection(),
	}); err != nil {
		return nil, err
	}
	out := toCertificateAuthority(ca)
	return &out, nil
}

// parseConfiguration decodes the configuration of the types whose providers are ported; the others are
// refused by the service with 501.
func parseConfiguration(typ models.Type, raw json.RawMessage) (service.Configuration, error) {
	var out service.Configuration
	var err error
	switch typ {
	case models.TypeACME:
		out.ACME, err = parseACME(raw)
	case models.TypeAzureADCS:
		out.AzureADCS, err = parseAzureADCS(raw)
	case models.TypeAWSPCA:
		out.AWSPCA, err = parseAWSPCA(raw)
	case models.TypeADCS, models.TypeDigiCert, models.TypeAWSACMPublicCA, models.TypeVenafiTPP,
		models.TypeGoDaddy, models.TypeGCPCAS, models.TypeZeroSSL:
	}
	return out, err
}

type quotaReq struct {
	ProjectID *string `query:"projectId" validate:"omitempty,uuid"`
}

type quotaCount struct {
	Used  int  `json:"used"`
	Limit *int `json:"limit"`
}

type quotaRes struct {
	CertificateAuthorities         quotaCount `json:"certificateAuthorities"`
	InternalCertificateAuthorities quotaCount `json:"internalCertificateAuthorities"`
}

// RegisterQuota mounts GET /api/v1/cert-manager/ca/quota.
func (h *Handler) RegisterQuota(r *route.Router) {
	route.Register(r, route.Route[quotaReq, quotaRes]{
		Method: http.MethodGet, Path: "/", OperationID: "getCertificateAuthorityQuotaV1",
		Tags: []string{"PKI Certificate Authorities"}, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *quotaReq) (*quotaRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.activeProject(ctx, actor, req.ProjectID)
			if err != nil {
				return nil, err
			}
			all, internal, err := h.svc.Quotas(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			return &quotaRes{
				CertificateAuthorities:         quotaCount{Used: all.Used, Limit: all.Limit},
				InternalCertificateAuthorities: quotaCount{Used: internal.Used, Limit: internal.Limit},
			}, nil
		},
	})
}

func looksLikeURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && u.Scheme != "" && u.Host != ""
}

func isIP(s string) bool {
	_, err := netip.ParseAddr(s)
	return err == nil
}
