package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/domain/certificates/certificate/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditEventType string

const (
	AuditGetCert           AuditEventType = "get-cert"
	AuditGetCertBody       AuditEventType = "get-cert-body"
	AuditGetCertBundle     AuditEventType = "get-cert-bundle"
	AuditGetCertPrivateKey AuditEventType = "get-cert-private-key"
)

// AuditEvent is one certificate audit log entry.
type AuditEvent struct {
	Type            AuditEventType
	ProjectID       string
	CertID          uuid.UUID
	CommonName      string
	SerialNumber    string
	ApplicationID   *uuid.UUID
	ApplicationName *string
}

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, event AuditEvent) error
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
}

func New(svc *service.Service, audit AuditLog) *Handler {
	return &Handler{svc: svc, audit: audit}
}

var tags = []string{"PKI Certificates"}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, t AuditEventType, cert *models.Certificate, appName *string) error {
	return h.audit.Record(ctx, actor, AuditEvent{
		Type: t, ProjectID: cert.ProjectID(), CertID: cert.ID(), CommonName: cert.CommonName(),
		SerialNumber: cert.SerialNumber(), ApplicationID: cert.ApplicationID(), ApplicationName: appName,
	})
}

func addNoCacheHeaders(ctx context.Context) {
	header := route.ResponseWriter(ctx).Header()
	header.Set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate")
	header.Set("Pragma", "no-cache")
	header.Set("Expires", "0")
	header.Set("Surrogate-Control", "no-store")
}

type byIDReq struct {
	ID string `path:"id" validate:"uuid"`
}

func (r *byIDReq) lookup() service.Lookup {
	id := uuid.MustParse(r.ID)
	return service.Lookup{ID: &id}
}

type getReq struct {
	ID             string `path:"id" validate:"uuid"`
	IncludeDeleted *bool  `query:"includeDeleted" doc:"Whether to return the certificate if it has been deleted."`
}

type getRes struct {
	Certificate CertificateDetails `json:"certificate"`
}

type bodyRes struct {
	Certificate      string  `json:"certificate"`
	CertificateChain *string `json:"certificateChain"`
	SerialNumber     string  `json:"serialNumber"`
}

type bundleRes struct {
	Certificate      string  `json:"certificate"`
	CertificateChain *string `json:"certificateChain"`
	PrivateKey       *string `json:"privateKey"`
	SerialNumber     string  `json:"serialNumber"`
}

// PrivateKey is a plain-text response, as Fastify sends a returned string.
type PrivateKey string

func (p PrivateKey) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, err := w.Write([]byte(p))
	return err
}

func trimmedPtr(s *string) *string {
	if s == nil {
		return nil
	}
	t := strings.TrimSpace(*s)
	return &t
}

// Register mounts the routes under /api/v1/cert-manager/certificates.
func (h *Handler) Register(r *route.Router) {
	registerPending(r, pendingV1Routes)

	route.Register(r, route.Route[getReq, getRes]{
		Method: http.MethodGet, Path: "/{id}", OperationID: "getCertificate", Summary: "Get certificate", Tags: tags,
		RateLimit: route.ReadLimit,
		Auth:      route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *getReq) (*getRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			id := uuid.MustParse(req.ID)
			view, err := h.svc.Get(ctx, actor, service.GetInput{Lookup: service.Lookup{ID: &id}, IncludeDeleted: req.IncludeDeleted != nil && *req.IncludeDeleted})
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, AuditGetCert, view.Details.Certificate, view.Details.ApplicationName); err != nil {
				return nil, err
			}
			return &getRes{Certificate: toCertificateDetails(view)}, nil
		},
	})

	route.Register(r, route.Route[byIDReq, PrivateKey]{
		Method: http.MethodGet, Path: "/{id}/private-key", OperationID: "getCertificatePrivateKey",
		Summary: "Get certificate private key", Tags: tags, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *byIDReq) (*PrivateKey, error) {
			return h.privateKey(ctx, req.lookup())
		},
	})

	route.Register(r, route.Route[byIDReq, bundleRes]{
		Method: http.MethodGet, Path: "/{id}/bundle", OperationID: "getCertificateBundle",
		Summary: "Get certificate bundle including the certificate, chain, and private key.", Tags: tags,
		RateLimit: route.ReadLimit,
		Auth:      route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *byIDReq) (*bundleRes, error) {
			return h.bundle(ctx, req.lookup())
		},
	})

	route.Register(r, route.Route[byIDReq, bodyRes]{
		Method: http.MethodGet, Path: "/{id}/certificate", OperationID: "getCertificateBody",
		Summary: "Get certificate body of certificate", Tags: tags, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *byIDReq) (*bodyRes, error) {
			return h.body(ctx, req.lookup())
		},
	})
}

func (h *Handler) privateKey(ctx context.Context, l service.Lookup) (*PrivateKey, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	m, err := h.svc.GetPrivateKey(ctx, actor, l)
	if err != nil {
		return nil, err
	}
	if err := h.record(ctx, actor, AuditGetCertPrivateKey, m.Certificate, m.ApplicationName); err != nil {
		return nil, err
	}
	addNoCacheHeaders(ctx)
	key := PrivateKey(strings.TrimSpace(*m.PrivateKey))
	return &key, nil
}

func (h *Handler) bundle(ctx context.Context, l service.Lookup) (*bundleRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	m, err := h.svc.GetBundle(ctx, actor, l)
	if err != nil {
		return nil, err
	}
	if err := h.record(ctx, actor, AuditGetCertBundle, m.Certificate, m.ApplicationName); err != nil {
		return nil, err
	}
	addNoCacheHeaders(ctx)
	return &bundleRes{
		Certificate: strings.TrimSpace(m.CertificatePEM), CertificateChain: trimmedPtr(m.CertificateChain),
		PrivateKey: trimmedPtr(m.PrivateKey), SerialNumber: strings.TrimSpace(m.Certificate.SerialNumber()),
	}, nil
}

func (h *Handler) body(ctx context.Context, l service.Lookup) (*bodyRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	m, err := h.svc.GetBody(ctx, actor, l)
	if err != nil {
		return nil, err
	}
	if err := h.record(ctx, actor, AuditGetCertBody, m.Certificate, m.ApplicationName); err != nil {
		return nil, err
	}
	return &bodyRes{
		Certificate: strings.TrimSpace(m.CertificatePEM), CertificateChain: trimmedPtr(m.CertificateChain),
		SerialNumber: strings.TrimSpace(m.Certificate.SerialNumber()),
	}, nil
}
