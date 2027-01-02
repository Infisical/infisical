package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type (
	caNameReq struct {
		CaName string `path:"caName"`
	}
	ocspReq struct {
		CaID string `path:"caId"`
	}
)

// RegisterV2 mounts /api/v2/pki/ca.
func (h *Handler) RegisterV2(r *route.Router) {
	route.Register(r, route.Route[genericListReq, route.Empty]{
		Method: http.MethodGet, Path: "/", OperationID: "listCertificateAuthoritiesV2", Tags: []string{"PKI Certificate Authorities"},
		RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(context.Context, *genericListReq) (*route.Empty, error) {
			return nil, notPorted("Listing certificate authorities of every type")
		},
	})
}

// RegisterOcsp mounts /api/v1/cert-manager/ocsp, the public OCSP responder.
func (h *Handler) RegisterOcsp(r *route.Router) {
	route.Register(r, route.Route[ocspReq, route.Empty]{
		Method: http.MethodPost, Path: "/{caId}", OperationID: "postOcspRequest", Tags: []string{"PKI Certificate Authorities"},
		RateLimit: route.ReadLimit,
		Handler:   func(context.Context, *ocspReq) (*route.Empty, error) { return nil, notPorted("The OCSP responder") },
	})
	route.Register(r, route.Route[ocspReq, route.Empty]{
		Method: http.MethodGet, Path: "/{caId}/*", OperationID: "getOcspRequest", Tags: []string{"PKI Certificate Authorities"},
		RateLimit: route.ReadLimit,
		Handler:   func(context.Context, *ocspReq) (*route.Empty, error) { return nil, notPorted("The OCSP responder") },
	})
}

// RegisterDeprecatedInternal mounts /api/v1/pki/ca/internal, the name-addressed internal CA routes.
func (h *Handler) RegisterDeprecatedInternal(r *route.Router) {
	authed := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"PKI Certificate Authorities"}
	route.Register(r, route.Route[genericListReq, route.Empty]{
		Method: http.MethodGet, Path: "/", Tags: tags, RateLimit: route.ReadLimit, Auth: authed, Hidden: true,
		Handler: func(context.Context, *genericListReq) (*route.Empty, error) {
			return nil, notPorted("The deprecated internal CA routes")
		},
	})
	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method: http.MethodPost, Path: "/", Tags: tags, RateLimit: route.WriteLimit, Auth: authed, Hidden: true,
		Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
			return nil, notPorted("The deprecated internal CA routes")
		},
	})
	for _, method := range []string{http.MethodGet, http.MethodPatch, http.MethodDelete} {
		limit := route.WriteLimit
		if method == http.MethodGet {
			limit = route.ReadLimit
		}
		route.Register(r, route.Route[caNameReq, route.Empty]{
			Method: method, Path: "/{caName}", Tags: tags, RateLimit: limit, Auth: authed, Hidden: true,
			Handler: func(context.Context, *caNameReq) (*route.Empty, error) {
				return nil, notPorted("The deprecated internal CA routes")
			},
		})
	}
}
