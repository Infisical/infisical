// Package handler declares the SSO sign-in routes. They share their mount points with the SSO config
// routes, so each Register* function is called from inside the config capability's mount.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/userfederation/ssosignin/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type signInRoute struct {
	method, path, operationID, provider string
	limit                               route.RateLimit
}

func registerNotPorted(r *route.Router, routes []signInRoute) {
	for _, rt := range routes {
		provider := rt.provider
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: rt.method, Path: rt.path, OperationID: rt.operationID, RateLimit: rt.limit,
			Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
				return nil, service.SignInNotPorted(provider)
			},
		})
	}
}

// RegisterSSO mounts the SAML, social and token exchange routes under /api/v1/sso.
func (h *Handler) RegisterSSO(r *route.Router) {
	registerNotPorted(r, []signInRoute{
		{http.MethodGet, "/redirect/saml2/organizations/domain/{domain}", "redirectSamlByDomain", "SAML", route.ReadLimit},
		{http.MethodGet, "/redirect/saml2/organizations/{orgSlug}", "redirectSamlByOrgSlug", "SAML", route.ReadLimit},
		{http.MethodGet, "/redirect/saml2/{samlConfigId}", "redirectSamlByConfigId", "SAML", route.ReadLimit},
		{http.MethodPost, "/saml2/{samlConfigId}", "samlAcs", "SAML", route.WriteLimit},
		{http.MethodGet, "/redirect/google", "redirectGoogleSSO", "Google", route.NoLimit},
		{http.MethodGet, "/google", "googleLoginCallback", "Google", route.NoLimit},
		{http.MethodGet, "/redirect/github", "redirectGitHubSSO", "GitHub", route.NoLimit},
		{http.MethodGet, "/github", "githubLoginCallback", "GitHub", route.NoLimit},
		{http.MethodGet, "/redirect/gitlab", "redirectGitLabSSO", "GitLab", route.NoLimit},
		{http.MethodGet, "/gitlab", "gitlabLoginCallback", "GitLab", route.NoLimit},
		{http.MethodGet, "/redirect/organizations/{orgSlug}", "redirectOrgSSO", "organization SSO", route.AuthLimit},
		{http.MethodPost, "/token-exchange", "exchangeOAuthToken", "a provider token", route.NoLimit},
	})
}

type manageGroupMembershipsReq struct {
	OrgID string `query:"orgId" validate:"required"`
}

type manageGroupMembershipsRes struct {
	IsEnabled bool `json:"isEnabled"`
}

// RegisterOIDC mounts the OIDC sign-in routes under /api/v1/sso/oidc.
func (h *Handler) RegisterOIDC(r *route.Router) {
	registerNotPorted(r, []signInRoute{
		{http.MethodGet, "/login", "redirectOidcLogin", "OIDC", route.AuthLimit},
		{http.MethodGet, "/callback", "oidcCallback", "OIDC", route.NoLimit},
		{http.MethodGet, "/login/error", "", "OIDC", route.NoLimit},
	})
	route.Register(r, route.Route[manageGroupMembershipsReq, manageGroupMembershipsRes]{
		Method: http.MethodGet, Path: "/manage-group-memberships",
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *manageGroupMembershipsReq) (*manageGroupMembershipsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			enabled, err := h.svc.IsManageGroupMembershipsEnabled(ctx, actor, req.OrgID)
			if err != nil {
				return nil, err
			}
			return &manageGroupMembershipsRes{IsEnabled: enabled}, nil
		},
	})
}

// RegisterLDAP mounts the LDAP sign-in route under /api/v1/sso/ldap, and without an operationId under the
// deprecated /api/v1/ldap.
func (h *Handler) RegisterLDAP(r *route.Router, legacy bool) {
	operationID := "loginWithLdapSso"
	if legacy {
		operationID = ""
	}
	registerNotPorted(r, []signInRoute{{http.MethodPost, "/login", operationID, "LDAP", route.WriteLimit}})
}
