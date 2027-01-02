package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/domain/certificates/certificate/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	RecordOrFail(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput) error
}

// Telemetry records a product analytics event for the request's actor and org.
type Telemetry interface {
	Record(ctx context.Context, event string, properties map[string]any)
}

type Handler struct {
	svc       *service.Service
	audit     AuditLog
	telemetry Telemetry
	// certManagerProject picks the Certificate Manager project of routes addressed by organization
	// (projectid.InjectCertManager).
	certManagerProject func(http.Handler) http.Handler
}

func New(svc *service.Service, audit AuditLog, telemetry Telemetry, certManagerProject func(http.Handler) http.Handler) *Handler {
	return &Handler{svc: svc, audit: audit, telemetry: telemetry, certManagerProject: certManagerProject}
}

var tags = []string{"PKI Certificates"}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, t auditlog.EventType, cert *models.Certificate, appName *string) error {
	id, cn, serial, appID := cert.ID().String(), cert.CommonName(), cert.SerialNumber(), idString(cert.ApplicationID())
	var metadata any
	switch t {
	case auditlog.EventTypeGetCert:
		metadata = auditlog.GetCertEventMetadata{CertID: id, Cn: cn, SerialNumber: serial, ApplicationID: appID, ApplicationName: appName}
	case auditlog.EventTypeGetCertBody:
		metadata = auditlog.GetCertBodyEventMetadata{CertID: id, Cn: cn, SerialNumber: serial, ApplicationID: appID, ApplicationName: appName}
	case auditlog.EventTypeGetCertBundle:
		metadata = auditlog.GetCertBundleEventMetadata{CertID: id, Cn: cn, SerialNumber: serial, ApplicationID: appID, ApplicationName: appName}
	case auditlog.EventTypeGetCertPrivateKey:
		metadata = auditlog.GetCertPrivateKeyEventMetadata{CertID: id, Cn: cn, SerialNumber: serial, ApplicationID: appID, ApplicationName: appName}
	default:
		return errutil.InternalServer("Failed to record the audit log").WithErrf("certificate handler record: unknown event %q", t)
	}
	return h.recordEvent(ctx, actor, cert.ProjectID(), t, metadata)
}

func (h *Handler) recordEvent(ctx context.Context, actor *auth.Identity, projectID string, t auditlog.EventType, metadata any) error {
	return h.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{Type: t, Metadata: metadata}, ProjectID: projectID})
}

func idString(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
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
	h.registerManage(r, h.certManagerProject)
	h.registerDelete(r)
	h.registerPkcs12(r)
	h.registerAssignApplication(r)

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
			if err := h.record(ctx, actor, auditlog.EventTypeGetCert, view.Details.Certificate, view.Details.ApplicationName); err != nil {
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
	if err := h.record(ctx, actor, auditlog.EventTypeGetCertPrivateKey, m.Certificate, m.ApplicationName); err != nil {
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
	if err := h.record(ctx, actor, auditlog.EventTypeGetCertBundle, m.Certificate, m.ApplicationName); err != nil {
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
	if err := h.record(ctx, actor, auditlog.EventTypeGetCertBody, m.Certificate, m.ApplicationName); err != nil {
		return nil, err
	}
	return &bodyRes{
		Certificate: strings.TrimSpace(m.CertificatePEM), CertificateChain: trimmedPtr(m.CertificateChain),
		SerialNumber: strings.TrimSpace(m.Certificate.SerialNumber()),
	}, nil
}
