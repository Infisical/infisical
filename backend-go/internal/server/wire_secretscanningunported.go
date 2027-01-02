package server

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Secret Scanning and honey token routes that are declared with their TS method, path, auth and rate limit
// but not ported yet: they answer 501 after authentication instead of falling through to a 404.

type unportedRoute struct {
	method      string
	path        string
	operationID string
	limit       route.RateLimit
	auth        []auth.AuthMode
}

var (
	jwtOnly        = []auth.AuthMode{auth.AuthModeJWT}
	jwtOAuth       = []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeOAuth}
	jwtTokenOAuth  = []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth}
	jwtTokenAccess = []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken}
)

func secretScanningProviderRoutes(typeID string) []unportedRoute {
	return []unportedRoute{
		{http.MethodGet, "/", "list" + typeID + "DataSources", route.ReadLimit, jwtTokenOAuth},
		{http.MethodGet, "/{dataSourceId}", "get" + typeID + "DataSource", route.ReadLimit, jwtTokenOAuth},
		{http.MethodGet, "/data-source-name/{sourceName}", "get" + typeID + "DataSourceByName", route.ReadLimit, jwtTokenOAuth},
		{http.MethodPost, "/", "create" + typeID + "DataSource", route.WriteLimit, jwtTokenAccess},
		{http.MethodPatch, "/{dataSourceId}", "update" + typeID + "DataSource", route.WriteLimit, jwtTokenAccess},
		{http.MethodDelete, "/{dataSourceId}", "delete" + typeID + "DataSource", route.WriteLimit, jwtTokenAccess},
		{http.MethodPost, "/{dataSourceId}/scan", "trigger" + typeID + "DataSourceScan", route.WriteLimit, jwtTokenAccess},
		{http.MethodPost, "/{dataSourceId}/resources/{resourceId}/scan", "trigger" + typeID + "DataSourceResourceScan", route.WriteLimit, jwtTokenAccess},
		{http.MethodGet, "/{dataSourceId}/resources", "list" + typeID + "DataSourceResources", route.ReadLimit, jwtTokenOAuth},
		{http.MethodPost, "/{dataSourceId}/resources", "add" + typeID + "DataSourceResource", route.WriteLimit, jwtTokenAccess},
		{http.MethodPost, "/{dataSourceId}/resources/all", "addAll" + typeID + "DataSourceResources", route.WriteLimit, jwtTokenAccess},
		{http.MethodDelete, "/{dataSourceId}/resources/{resourceId}", "remove" + typeID + "DataSourceResource", route.WriteLimit, jwtTokenAccess},
		{http.MethodGet, "/{dataSourceId}/scans", "list" + typeID + "DataSourceScans", route.ReadLimit, jwtTokenOAuth},
		{http.MethodGet, "/{dataSourceId}/resources-dashboard", "list" + typeID + "DataSourceResourcesDashboard", route.ReadLimit, jwtOAuth},
		{http.MethodGet, "/{dataSourceId}/available-resources", "list" + typeID + "DataSourceAvailableResources", route.ReadLimit, jwtOAuth},
		{http.MethodGet, "/{dataSourceId}/scans-dashboard", "list" + typeID + "DataSourceScansDashboard", route.ReadLimit, jwtOAuth},
	}
}

var legacySecretScanningRoutes = []unportedRoute{
	{http.MethodPost, "/create-installation-session/organization", "", route.WriteLimit, jwtOnly},
	{http.MethodPost, "/link-installation", "", route.WriteLimit, jwtOnly},
	{http.MethodGet, "/installation-status/organization/{organizationId}", "", route.ReadLimit, jwtOAuth},
	{http.MethodGet, "/organization/{organizationId}/risks/export", "", route.ReadLimit, jwtOAuth},
	{http.MethodGet, "/organization/{organizationId}/risks", "", route.ReadLimit, jwtOAuth},
	{http.MethodPost, "/organization/{organizationId}/risks/{riskId}/status", "", route.WriteLimit, jwtOAuth},
}

var honeyTokenRoutes = []unportedRoute{
	{http.MethodGet, "/limits", "getHoneyTokenLimits", route.ReadLimit, jwtOAuth},
	{http.MethodPost, "/", "createHoneyToken", route.WriteLimit, jwtOAuth},
	{http.MethodGet, "/{id}", "getHoneyToken", route.ReadLimit, jwtOAuth},
	{http.MethodPatch, "/{id}", "updateHoneyToken", route.WriteLimit, jwtOAuth},
	{http.MethodPost, "/{id}/reset", "resetHoneyToken", route.WriteLimit, jwtOAuth},
	{http.MethodPost, "/{id}/revoke", "revokeHoneyToken", route.WriteLimit, jwtOAuth},
	{http.MethodDelete, "/{id}", "deleteHoneyToken", route.WriteLimit, jwtOAuth},
	{http.MethodGet, "/{id}/credentials", "getHoneyTokenCredentials", route.ReadLimit, jwtOAuth},
	{http.MethodGet, "/{id}/events", "listHoneyTokenEvents", route.ReadLimit, jwtOAuth},
}

func honeyTokenConfigRoutes(typeID string) []unportedRoute {
	return []unportedRoute{
		{http.MethodPut, "/configs", "upsert" + typeID + "HoneyTokenConfig", route.WriteLimit, jwtOAuth},
		{http.MethodPost, "/configs/test-connection", "test" + typeID + "HoneyTokenConfigConnection", route.WriteLimit, jwtOAuth},
		{http.MethodGet, "/configs", "get" + typeID + "HoneyTokenConfig", route.ReadLimit, jwtOAuth},
		{http.MethodPost, "/trigger", "trigger" + typeID + "HoneyToken", route.WriteLimit, nil},
	}
}

var secretScanningWebhookRoutes = []unportedRoute{
	{http.MethodPost, "/github", "", route.WriteLimit, nil},
	{http.MethodPost, "/bitbucket", "", route.WriteLimit, nil},
	{http.MethodPost, "/gitlab", "", route.WriteLimit, nil},
}

func registerUnported(r *route.Router, routes []unportedRoute, what string) {
	for _, u := range routes {
		rt := route.Route[route.Empty, route.Empty]{
			Method:      u.method,
			Path:        u.path,
			OperationID: u.operationID,
			Hidden:      true,
			RateLimit:   u.limit,
			Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
				return nil, errutil.NotImplemented("%s is not implemented in the Go backend yet", what)
			},
		}
		if u.auth != nil {
			rt.Auth = route.Auth(u.auth...)
		}
		route.Register(r, rt)
	}
}

func init() {
	RegisterDomain(Domain{
		Name: "secretscanning/unported",
		Mount: func(w *Wiring) {
			for path, typeID := range map[string]string{"github": "GitHub", "gitlab": "GitLab", "bitbucket": "Bitbucket"} {
				w.Router.Route("/api/v2/secret-scanning/data-sources/"+path, func(r *route.Router) {
					registerUnported(r, secretScanningProviderRoutes(typeID), "Secret Scanning "+typeID+" Data Sources")
				})
			}
			w.Router.Route("/secret-scanning/webhooks", func(r *route.Router) {
				registerUnported(r, secretScanningWebhookRoutes, "Secret Scanning webhooks")
			})
			w.Router.Route("/api/v1/secret-scanning", func(r *route.Router) {
				registerUnported(r, legacySecretScanningRoutes, "Legacy Secret Scanning")
			})
			w.Router.Route("/api/v1/honey-tokens", func(r *route.Router) {
				for path, typeID := range map[string]string{"aws": "Aws", "openai": "Openai"} {
					r.Route("/"+path, func(r *route.Router) { registerUnported(r, honeyTokenConfigRoutes(typeID), "Honey Token Configs") })
				}
				registerUnported(r, honeyTokenRoutes, "Honey Tokens")
			})
		},
	})
}
