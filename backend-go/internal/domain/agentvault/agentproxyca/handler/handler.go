// Package handler exposes the org's Agent Proxy CA to proxies. Spec: backend/src/ee/routes/v1/agent-proxy-ca-router.ts.
package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/agentvault/agentproxyca/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
}

func New(svc *service.Service, auditLog AuditLog) *Handler {
	return &Handler{svc: svc, audit: auditLog}
}

type (
	rootCARes struct {
		Certificate  string    `json:"certificate"`
		KeyAlgorithm string    `json:"keyAlgorithm"`
		IssuedAt     time.Time `json:"issuedAt"`
		Expiration   time.Time `json:"expiration"`
		SerialNumber string    `json:"serialNumber"`
	}
	signReq struct {
		Body struct {
			PublicKey *string `json:"publicKey" validate:"required"`
		}
	}
	signRes struct {
		Certificate  string    `json:"certificate"`
		IssuedAt     time.Time `json:"issuedAt"`
		Expiration   time.Time `json:"expiration"`
		SerialNumber string    `json:"serialNumber"`
	}
)

func jsDate(t time.Time) time.Time { return t.UTC().Truncate(time.Millisecond) }

func (h *Handler) Register(r *route.Router) {
	identityOnly := route.Auth(auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[route.Empty, rootCARes]{
		Method: http.MethodGet, Path: "/", Hidden: true, RateLimit: route.ReadLimit, Auth: identityOnly,
		Handler: func(ctx context.Context, _ *route.Empty) (*rootCARes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ca, err := h.svc.GetRootCA(ctx, actor)
			if err != nil {
				return nil, err
			}
			return &rootCARes{
				Certificate: ca.Certificate, KeyAlgorithm: ca.KeyAlgorithm, IssuedAt: jsDate(ca.IssuedAt),
				Expiration: jsDate(ca.Expiration), SerialNumber: ca.SerialNumber,
			}, nil
		},
	})

	route.Register(r, route.Route[signReq, signRes]{
		Method: http.MethodPost, Path: "/sign", Hidden: true, RateLimit: route.WriteLimit, Auth: identityOnly,
		Validate: func(_ context.Context, req *signReq) error {
			trimmed := strings.TrimSpace(*req.Body.PublicKey)
			req.Body.PublicKey = &trimmed
			if trimmed == "" {
				return errutil.Issues(errutil.TooSmall(errutil.SizeString, 1, "", "publicKey"))
			}
			return nil
		},
		Handler: func(ctx context.Context, req *signReq) (*signRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			intermediate, err := h.svc.SignIntermediate(ctx, actor, *req.Body.PublicKey)
			if err != nil {
				return nil, err
			}
			expiration := jsDate(intermediate.Expiration)
			h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
				Type: audit.EventTypeSignAgentProxyIntermediateCa,
				Metadata: audit.SignAgentProxyIntermediateCaEventMetadata{
					SerialNumber: intermediate.SerialNumber, Expiration: expiration.Format("2006-01-02T15:04:05.000Z"),
				},
			}})
			return &signRes{
				Certificate: intermediate.CertificatePEM, IssuedAt: jsDate(intermediate.IssuedAt),
				Expiration: expiration, SerialNumber: intermediate.SerialNumber,
			}, nil
		},
	})
}
