package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/models"
	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/service"
	cmihandler "github.com/infisical/api/internal/domain/certificates/certmanagerinstance/handler"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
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

type valueRuleRes struct {
	Allowed  *[]string `json:"allowed,omitempty"`
	Required *[]string `json:"required,omitempty"`
	Denied   *[]string `json:"denied,omitempty"`
}

func listOf(values []string) *[]string {
	if values == nil {
		return nil
	}
	return &values
}

func valueRuleOf(r models.ValueRule) valueRuleRes {
	return valueRuleRes{Allowed: listOf(r.Allowed), Required: listOf(r.Required), Denied: listOf(r.Denied)}
}

type typedRuleRes struct {
	Type string `json:"type"`
	valueRuleRes
}

type algorithmsRes struct {
	Signature    *[]string `json:"signature,omitempty"`
	KeyAlgorithm *[]string `json:"keyAlgorithm,omitempty"`
}

type validityRes struct {
	Max *string `json:"max,omitempty"`
}

type basicConstraintsRes struct {
	IsCA          *models.PolicyState `json:"isCA,omitempty"`
	MaxPathLength *int                `json:"maxPathLength,omitempty"`
}

type customExtensionRes struct {
	OID      string              `json:"oid"`
	Label    *string             `json:"label,omitempty"`
	Critical *models.Criticality `json:"critical,omitempty"`
	valueRuleRes
}

// Policy is the certificate policy wire shape. A rule the policy does not set is left out.
type Policy struct {
	ID                        uuid.UUID             `json:"id"`
	ProjectID                 string                `json:"projectId"`
	Name                      string                `json:"name"`
	Description               *string               `json:"description"`
	Subject                   *[]typedRuleRes       `json:"subject,omitempty"`
	SANs                      *[]typedRuleRes       `json:"sans,omitempty"`
	KeyUsages                 *valueRuleRes         `json:"keyUsages,omitempty"`
	ExtendedKeyUsages         *valueRuleRes         `json:"extendedKeyUsages,omitempty"`
	Algorithms                *algorithmsRes        `json:"algorithms,omitempty"`
	Validity                  *validityRes          `json:"validity,omitempty"`
	BasicConstraints          *basicConstraintsRes  `json:"basicConstraints,omitempty"`
	AllowWildcardCertificates bool                  `json:"allowWildcardCertificates"`
	CustomExtensions          *[]customExtensionRes `json:"customExtensions,omitempty"`
	CreatedAt                 time.Time             `json:"createdAt"`
	UpdatedAt                 time.Time             `json:"updatedAt"`
}

func policyOf(p *models.Policy) Policy {
	r := p.Rules()
	out := Policy{
		ID: p.ID(), ProjectID: p.ProjectID(), Name: p.Name(), Description: p.Description(),
		AllowWildcardCertificates: r.AllowWildcardCertificates, CreatedAt: p.CreatedAt(), UpdatedAt: p.UpdatedAt(),
	}
	if r.Subject != nil {
		subject := make([]typedRuleRes, len(r.Subject))
		for i, s := range r.Subject {
			subject[i] = typedRuleRes{Type: string(s.Type), valueRuleRes: valueRuleOf(s.ValueRule)}
		}
		out.Subject = &subject
	}
	if r.SANs != nil {
		sans := make([]typedRuleRes, len(r.SANs))
		for i, s := range r.SANs {
			sans[i] = typedRuleRes{Type: string(s.Type), valueRuleRes: valueRuleOf(s.ValueRule)}
		}
		out.SANs = &sans
	}
	if r.KeyUsages != nil {
		v := valueRuleOf(*r.KeyUsages)
		out.KeyUsages = &v
	}
	if r.ExtendedKeyUsages != nil {
		v := valueRuleOf(*r.ExtendedKeyUsages)
		out.ExtendedKeyUsages = &v
	}
	if r.Algorithms != nil {
		out.Algorithms = &algorithmsRes{Signature: listOf(r.Algorithms.Signature), KeyAlgorithm: listOf(r.Algorithms.KeyAlgorithm)}
	}
	if r.Validity != nil {
		out.Validity = &validityRes{Max: r.Validity.Max}
	}
	if r.BasicConstraints != nil {
		out.BasicConstraints = &basicConstraintsRes{IsCA: r.BasicConstraints.IsCA, MaxPathLength: r.BasicConstraints.MaxPathLength}
	}
	if r.CustomExtensions != nil {
		extensions := make([]customExtensionRes, len(r.CustomExtensions))
		for i, e := range r.CustomExtensions {
			extensions[i] = customExtensionRes{OID: e.OID, Label: e.Label, Critical: e.Critical, valueRuleRes: valueRuleOf(e.ValueRule)}
		}
		out.CustomExtensions = &extensions
	}
	return out
}

type policyRes struct {
	CertificatePolicy Policy `json:"certificatePolicy"`
}

type listRes struct {
	CertificatePolicies []Policy `json:"certificatePolicies"`
	TotalCount          int      `json:"totalCount"`
}

type createReq struct {
	Body policyBody
}

type listReq struct {
	Offset       int     `query:"offset" default:"0" validate:"min=0"`
	Limit        int     `query:"limit" default:"20" validate:"min=1,max=100"`
	Search       *string `query:"search"`
	ProjectID    *string `query:"projectId" validate:"omitempty,uuid"`
	EditableOnly *string `query:"editableOnly" validate:"omitempty,oneof=true false" enum:"true,false"`
}

type idReq struct {
	ID string `path:"id" validate:"uuid"`
}

type getReq struct {
	ID            string  `path:"id" validate:"uuid"`
	ApplicationID *string `query:"applicationId" validate:"omitempty,uuid"`
}

type updateReq struct {
	ID   string `path:"id" validate:"uuid"`
	Body policyBody
}

type createMetadata struct {
	CertificatePolicyID       uuid.UUID `json:"certificatePolicyId"`
	Name                      string    `json:"name"`
	ProjectID                 string    `json:"projectId"`
	AllowWildcardCertificates bool      `json:"allowWildcardCertificates"`
	CustomExtensionOIDs       *[]string `json:"customExtensionOids,omitempty"`
}

type updateMetadata struct {
	CertificatePolicyID       uuid.UUID `json:"certificatePolicyId"`
	Name                      string    `json:"name"`
	AllowWildcardCertificates bool      `json:"allowWildcardCertificates"`
	CustomExtensionOIDs       *[]string `json:"customExtensionOids,omitempty"`
}

type policyMetadata struct {
	CertificatePolicyID uuid.UUID `json:"certificatePolicyId"`
	Name                string    `json:"name"`
}

type projectMetadata struct {
	ProjectID string `json:"projectId"`
}

var (
	tags      = []string{"PKI Certificate Policies"}
	authModes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[createReq, policyRes]{
		Method: http.MethodPost, Path: "/certificate-policies", OperationID: "createCertificatePolicy",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Validate: func(_ context.Context, req *createReq) error {
			if req.Body.Name == nil {
				return errutil.Invalid("Required", "name")
			}
			trimmed := trimSpace(*req.Body.Name)
			req.Body.Name = &trimmed
			if err := checkSlugName(trimmed); err != nil {
				return err
			}
			return checkDescription(req.Body.Description)
		},
		Handler: func(ctx context.Context, req *createReq) (*policyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			change, err := req.Body.change()
			if err != nil {
				return nil, err
			}
			projectID, err := cmihandler.ActiveProject(ctx, h.projects, actor, deref(req.Body.ProjectID))
			if err != nil {
				return nil, err
			}
			p, err := h.svc.Create(ctx, actor, service.CreateInput{
				ProjectID: projectID, Name: *req.Body.Name, Description: req.Body.Description, Rules: rulesOf(change),
			})
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeCreateCertificatePolicy, Metadata: createMetadata{
				CertificatePolicyID: p.ID(), Name: p.Name(), ProjectID: projectID,
				AllowWildcardCertificates: p.Rules().AllowWildcardCertificates, CustomExtensionOIDs: extensionOIDs(p),
			}}); err != nil {
				return nil, err
			}
			return &policyRes{CertificatePolicy: policyOf(p)}, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/certificate-policies", OperationID: "listCertificatePolicies",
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
			policies, total, err := h.svc.List(ctx, actor, service.ListInput{
				ProjectID: projectID, Offset: req.Offset, Limit: req.Limit, Search: deref(req.Search),
				EditableOnly: deref(req.EditableOnly) == "true",
			})
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, projectID, auditlog.Event{
				Type: auditlog.EventTypeListCertificatePolicies, Metadata: projectMetadata{ProjectID: projectID},
			}); err != nil {
				return nil, err
			}
			out := make([]Policy, len(policies))
			for i, p := range policies {
				out[i] = policyOf(p)
			}
			return &listRes{CertificatePolicies: out, TotalCount: total}, nil
		},
	})

	route.Register(r, route.Route[getReq, policyRes]{
		Method: http.MethodGet, Path: "/certificate-policies/{id}", OperationID: "getCertificatePolicy",
		Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *getReq) (*policyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			p, err := h.svc.Get(ctx, actor, uuid.MustParse(req.ID), deref(req.ApplicationID))
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, p.ProjectID(), auditlog.Event{
				Type: auditlog.EventTypeGetCertificatePolicy, Metadata: policyMetadata{CertificatePolicyID: p.ID(), Name: p.Name()},
			}); err != nil {
				return nil, err
			}
			return &policyRes{CertificatePolicy: policyOf(p)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, policyRes]{
		Method: http.MethodPatch, Path: "/certificate-policies/{id}", OperationID: "updateCertificatePolicy",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Validate: func(_ context.Context, req *updateReq) error {
			if n := req.Body.Name; n != nil && (len(*n) == 0 || len([]rune(*n)) > 255) {
				if len(*n) == 0 {
					return errutil.Invalid("String must contain at least 1 character(s)", "name")
				}
				return errutil.Invalid("Name must be between 1 and 255 characters", "name")
			}
			return checkDescription(req.Body.Description)
		},
		Handler: func(ctx context.Context, req *updateReq) (*policyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			change, err := req.Body.change()
			if err != nil {
				return nil, err
			}
			p, err := h.svc.Update(ctx, actor, uuid.MustParse(req.ID), service.UpdateInput{Name: req.Body.Name, Change: change})
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, p.ProjectID(), auditlog.Event{Type: auditlog.EventTypeUpdateCertificatePolicy, Metadata: updateMetadata{
				CertificatePolicyID: p.ID(), Name: p.Name(), AllowWildcardCertificates: p.Rules().AllowWildcardCertificates,
				CustomExtensionOIDs: extensionOIDs(p),
			}}); err != nil {
				return nil, err
			}
			return &policyRes{CertificatePolicy: policyOf(p)}, nil
		},
	})

	route.Register(r, route.Route[idReq, policyRes]{
		Method: http.MethodDelete, Path: "/certificate-policies/{id}", OperationID: "deleteCertificatePolicy",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *idReq) (*policyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			p, err := h.svc.Delete(ctx, actor, uuid.MustParse(req.ID))
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, p.ProjectID(), auditlog.Event{
				Type: auditlog.EventTypeDeleteCertificatePolicy, Metadata: policyMetadata{CertificatePolicyID: p.ID(), Name: p.Name()},
			}); err != nil {
				return nil, err
			}
			return &policyRes{CertificatePolicy: policyOf(p)}, nil
		},
	})
}

func extensionOIDs(p *models.Policy) *[]string {
	extensions := p.Rules().CustomExtensions
	if extensions == nil {
		return nil
	}
	oids := make([]string, len(extensions))
	for i, e := range extensions {
		oids[i] = e.OID
	}
	return &oids
}
