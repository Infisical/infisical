package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type deprecatedReq struct {
	CAName string `path:"caName"`
}

// RegisterDeprecatedType mounts the name-addressed /api/v1/pki/ca/<type> routes
// (deprecated-certificate-authority-routers). They are not ported yet and answer 501.
func (h *Handler) RegisterDeprecatedType(typ models.Type) func(r *route.Router) {
	return func(r *route.Router) {
		authModes := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
		notPorted := func(context.Context, *deprecatedReq) (*certificateAuthority, error) {
			return nil, errutil.NotImplemented("The deprecated %s certificate authority routes are not supported yet. Use /api/v1/cert-manager/ca/%s instead.", typ.DisplayName(), typ)
		}
		for _, rt := range []struct {
			method, path string
			limit        route.RateLimit
		}{
			{http.MethodGet, "/", route.ReadLimit},
			{http.MethodGet, "/{caName}", route.ReadLimit},
			{http.MethodPost, "/", route.WriteLimit},
			{http.MethodPatch, "/{caName}", route.WriteLimit},
			{http.MethodDelete, "/{caName}", route.WriteLimit},
		} {
			route.Register(r, route.Route[deprecatedReq, certificateAuthority]{
				Method: rt.method, Path: rt.path, Tags: []string{"PKI Certificate Authorities"}, Hidden: true,
				RateLimit: rt.limit, Auth: authModes, Handler: notPorted,
			})
		}
	}
}
