package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/httpx/route"
)

type (
	ocspReq struct {
		CaID string `path:"caId"`
	}
)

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
