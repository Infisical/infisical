package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/certificates/certificate/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type bySerialReq struct {
	SerialNumber string `path:"serialNumber"`
}

func (r *bySerialReq) lookup() service.Lookup { return service.Lookup{SerialNumber: r.SerialNumber} }

type deprecatedGetRes struct {
	Certificate Certificate `json:"certificate"`
}

var allModes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

// RegisterDeprecated mounts the serial-number routes under /api/v1/pki/certificates.
func (h *Handler) RegisterDeprecated(r *route.Router) {
	registerPending(r, pendingDeprecatedV1Routes)
	h.registerDeprecatedDelete(r)
	h.registerDeprecatedPkcs12(r)

	route.Register(r, route.Route[bySerialReq, deprecatedGetRes]{
		Method: http.MethodGet, Path: "/{serialNumber}", Summary: "Get certificate", Tags: tags,
		RateLimit: route.ReadLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *bySerialReq) (*deprecatedGetRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.Get(ctx, actor, service.GetInput{Lookup: req.lookup()})
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, auditlog.EventTypeGetCert, view.Details.Certificate, view.Details.ApplicationName); err != nil {
				return nil, err
			}
			return &deprecatedGetRes{Certificate: toCertificate(view.Details.Certificate)}, nil
		},
	})

	route.Register(r, route.Route[bySerialReq, PrivateKey]{
		Method: http.MethodGet, Path: "/{serialNumber}/private-key", Summary: "Get certificate private key",
		Tags: tags, RateLimit: route.ReadLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *bySerialReq) (*PrivateKey, error) {
			return h.privateKey(ctx, req.lookup())
		},
	})

	route.Register(r, route.Route[bySerialReq, bundleRes]{
		Method: http.MethodGet, Path: "/{serialNumber}/bundle",
		Summary: "Get certificate bundle including the certificate, chain, and private key.", Tags: tags,
		RateLimit: route.ReadLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *bySerialReq) (*bundleRes, error) {
			return h.bundle(ctx, req.lookup())
		},
	})

	route.Register(r, route.Route[bySerialReq, bodyRes]{
		Method: http.MethodGet, Path: "/{serialNumber}/certificate", Summary: "Get certificate body of certificate",
		Tags: tags, RateLimit: route.ReadLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *bySerialReq) (*bodyRes, error) {
			return h.body(ctx, req.lookup())
		},
	})
}
