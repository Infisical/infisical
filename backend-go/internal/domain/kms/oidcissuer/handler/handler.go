// Package handler serves each organization's OIDC issuer documents. The routes are public and shaped
// by OIDC Discovery and RFC 7517. Their paths are part of the issuer URL customers paste into their
// providers, so they can never move.
package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/oidcissuer/models"
	"github.com/infisical/api/internal/domain/kms/oidcissuer/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// The next key is published a full signing period (24h) before it signs, so a cached JWKS younger
// than that always holds the signing key.
const cacheControl = "public, max-age=3600, must-revalidate"

type Handler struct {
	svc *service.Service
}

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type orgReq struct {
	OrganizationID string `path:"organizationId" validate:"uuid"`
}

func (req *orgReq) orgID() (uuid.UUID, error) {
	id, err := uuid.Parse(req.OrganizationID)
	if err != nil {
		return uuid.Nil, errutil.Invalid("Invalid uuid", "organizationId")
	}
	return id, nil
}

type discoveryRes struct {
	Issuer                           string   `json:"issuer"`
	JWKSURI                          string   `json:"jwks_uri"`
	ResponseTypesSupported           []string `json:"response_types_supported"`
	SubjectTypesSupported            []string `json:"subject_types_supported"`
	IDTokenSigningAlgValuesSupported []string `json:"id_token_signing_alg_values_supported"`
	ScopesSupported                  []string `json:"scopes_supported"`
	ClaimsSupported                  []string `json:"claims_supported"`
}

type jwksRes struct {
	Keys []models.JWK `json:"keys"`
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[orgReq, discoveryRes]{
		Method:      http.MethodGet,
		Path:        "/organizations/{organizationId}/.well-known/openid-configuration",
		OperationID: "getOidcIssuerDiscoveryDocument",
		Hidden:      true,
		RateLimit:   ratelimit.PublicJwksLimit,
		Handler: func(ctx context.Context, req *orgReq) (*discoveryRes, error) {
			orgID, err := req.orgID()
			if err != nil {
				return nil, err
			}
			route.ResponseWriter(ctx).Header().Set("Cache-Control", cacheControl)
			doc, err := h.svc.DiscoveryDocument(orgID)
			if err != nil {
				return nil, err
			}
			return &discoveryRes{
				Issuer: doc.Issuer, JWKSURI: doc.JWKSURI,
				ResponseTypesSupported: doc.ResponseTypes, SubjectTypesSupported: doc.SubjectTypes,
				IDTokenSigningAlgValuesSupported: doc.SigningAlgorithms, ScopesSupported: doc.Scopes,
				ClaimsSupported: doc.Claims,
			}, nil
		},
	})

	route.Register(r, route.Route[orgReq, jwksRes]{
		Method:      http.MethodGet,
		Path:        "/organizations/{organizationId}/.well-known/jwks.json",
		OperationID: "getOidcIssuerJwks",
		Hidden:      true,
		RateLimit:   ratelimit.PublicJwksLimit,
		Handler: func(ctx context.Context, req *orgReq) (*jwksRes, error) {
			orgID, err := req.orgID()
			if err != nil {
				return nil, err
			}
			jwks, err := h.svc.JWKS(ctx, orgID)
			if err != nil {
				return nil, err
			}
			// An organization gets keys on its first sign, so an empty set must not be cached or that
			// first token fails to verify.
			header := route.ResponseWriter(ctx).Header()
			if len(jwks.Keys) > 0 {
				header.Set("Cache-Control", cacheControl)
			} else {
				header.Set("Cache-Control", "no-store")
			}
			return &jwksRes{Keys: jwks.Keys}, nil
		},
	})
}
