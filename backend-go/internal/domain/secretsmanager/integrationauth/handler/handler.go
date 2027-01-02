// Package handler declares the /api/v1/integration-auth routes of legacy native integrations.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// NotImplementedMessage answers every route of this package until it is ported.
const NotImplementedMessage = "Native integration authorizations are not yet supported by this server"

type pendingRoute struct {
	method      string
	path        string
	operationID string
	rateLimit   route.RateLimit
	auth        route.AuthSpec
}

var (
	userAuth           = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	userOrIdentityAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

// TODO(port): legacy-integrations-migration — these routes are declared with their TS method, path,
// operationId, auth and rate limit, and refuse with 501 until their behavior is ported.
var pending = []pendingRoute{
	{http.MethodGet, "/integration-options", "", route.ReadLimit, userOrIdentityAuth},
	{http.MethodGet, "/{integrationAuthId}", "getIntegrationAuth", route.ReadLimit, userOrIdentityAuth},
	{http.MethodPatch, "/{integrationAuthId}", "updateIntegrationAuth", route.WriteLimit, userOrIdentityAuth},
	{http.MethodDelete, "/", "deleteIntegrationAuths", route.WriteLimit, userOrIdentityAuth},
	{http.MethodDelete, "/{integrationAuthId}", "deleteIntegrationAuth", route.WriteLimit, userOrIdentityAuth},
	{http.MethodPost, "/oauth-token", "exchangeOauthToken", route.WriteLimit, userAuth},
	{http.MethodPost, "/access-token", "createIntegrationAuth", route.WriteLimit, userOrIdentityAuth},
	{http.MethodGet, "/{integrationAuthId}/apps", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/teams", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/vercel/branches", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/checkly/groups", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/github/orgs", "", route.ReadLimit, userAuth},
	{http.MethodPost, "/{integrationAuthId}/duplicate", "", route.WriteLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/github/envs", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/qovery/orgs", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/aws-secrets-manager/kms-keys", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/qovery/projects", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/qovery/environments", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/qovery/apps", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/qovery/containers", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/qovery/jobs", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/heroku/pipelines", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/railway/environments", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/railway/services", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/bitbucket/workspaces", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/bitbucket/environments", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/northflank/secret-groups", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/teamcity/build-configs", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/octopus-deploy/scope-values", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/vercel/custom-environments", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/octopus-deploy/spaces", "", route.ReadLimit, userAuth},
	{http.MethodGet, "/{integrationAuthId}/circleci/organizations", "", route.ReadLimit, userAuth},
}

func Register(r *route.Router) {
	for _, p := range pending {
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: p.method, Path: p.path, OperationID: p.operationID, RateLimit: p.rateLimit, Auth: p.auth,
			Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
				return nil, errutil.NotImplemented(NotImplementedMessage)
			},
		})
	}
}
