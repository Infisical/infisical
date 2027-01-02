// Package handler declares the /api/v3/external-migration routes (EnvKey, Vault and Doppler imports).
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// NotImplementedMessage answers every route of this package until it is ported.
const NotImplementedMessage = "External migrations are not yet supported by this server"

type pendingRoute struct {
	method      string
	path        string
	operationID string
	rateLimit   route.RateLimit
	auth        route.AuthSpec
}

var (
	userAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	jwtOnly  = route.Auth(auth.AuthModeJWT)
)

// TODO(port): legacy-integrations-migration — these routes are declared with their TS method, path,
// operationId, auth and rate limit, and refuse with 501 until their behavior is ported.
var pending = []pendingRoute{
	{http.MethodPost, "/env-key", "importEnvKeyDataV3", route.WriteLimit, jwtOnly},
	{http.MethodPost, "/vault", "importVaultDataV3", route.WriteLimit, jwtOnly},
	{http.MethodGet, "/custom-migration-enabled/{provider}", "getCustomMigrationEnabledV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/namespaces", "getVaultNamespacesV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/policies", "getVaultPoliciesV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/mounts", "getVaultMountsV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/auth-mounts", "getVaultAuthMountsV3", route.ReadLimit, userAuth},
	{http.MethodPost, "/vault/import-secrets", "importVaultSecretsV3", route.WriteLimit, jwtOnly},
	{http.MethodGet, "/vault/kubernetes-roles", "getVaultKubernetesRolesV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/database-roles", "getVaultDatabaseRolesV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/secret-paths", "getVaultSecretPathsV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/auth-roles/kubernetes", "getVaultKubernetesAuthRolesV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/vault/ldap-roles", "getVaultLdapRolesV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/doppler/projects", "getDopplerProjectsV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/doppler/environments", "getDopplerEnvironmentsV3", route.ReadLimit, userAuth},
	{http.MethodGet, "/doppler/doppler-configs", "getDopplerConfigsV3", route.ReadLimit, userAuth},
	{http.MethodPost, "/doppler/import-secrets", "importDopplerSecretsV3", route.WriteLimit, jwtOnly},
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
