// Package handler declares the /api/v1/insights routes (secret insights and secrets audit reports).
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// NotImplementedMessage answers every route of this package until it is ported.
const NotImplementedMessage = "Insights are not yet supported by this server"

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
	{http.MethodGet, "/secrets/summary", "getSecretsSummary", route.ReadLimit, userAuth},
	{http.MethodGet, "/secrets/projects", "getSecretsProjects", route.ReadLimit, userAuth},
	{http.MethodGet, "/secrets/access-volume", "getSecretsAccessVolume", route.ReadLimit, userAuth},
	{http.MethodGet, "/secrets/usage/auth-methods", "getSecretsUsageAuthMethods", route.ReadLimit, userAuth},
	{http.MethodGet, "/secrets/usage/static-secrets", "getStaticSecretsUsage", route.ReadLimit, userAuth},
	{http.MethodPost, "/secrets/reports", "createOrgSecretsAuditReport", route.WriteLimit, userAuth},
	{http.MethodGet, "/secrets/reports", "listOrgSecretsAuditReports", route.ReadLimit, userAuth},
	{http.MethodDelete, "/secrets/reports/{reportId}", "deleteOrgSecretsAuditReport", route.WriteLimit, userAuth},
	{http.MethodGet, "/{projectId}/secrets/calendar", "getInsightsCalendar", route.ReadLimit, userAuth},
	{http.MethodGet, "/{projectId}/secrets/access-volume", "getInsightsAccessVolume", route.ReadLimit, userAuth},
	{http.MethodGet, "/{projectId}/secrets/unused-access", "getInsightsUnusedAccess", route.ReadLimit, userAuth},
	{http.MethodGet, "/{projectId}/secrets/unused-access/{actorType}/{actorId}", "getInsightsUnusedAccessActor", route.ReadLimit, userAuth},
	{http.MethodGet, "/{projectId}/secrets/read-activity/{secretName}", "getInsightsSecretReadActivity", route.ReadLimit, userAuth},
	{http.MethodGet, "/{projectId}/usage/auth-methods", "getInsightsAuthMethodDistribution", route.ReadLimit, userAuth},
	{http.MethodGet, "/secrets/secrets-duplication", "getOrgInsightsSecretsDuplication", route.ReadLimit, userAuth},
	{http.MethodPost, "/secrets/search-by-value", "searchOrgInsightsSecretsByValue", route.WriteLimit, jwtOnly},
	{http.MethodGet, "/{projectId}/secrets/secrets-duplication", "getInsightsSecretsDuplication", route.ReadLimit, userAuth},
	{http.MethodGet, "/{projectId}/secrets/summary", "getInsightsSummary", route.ReadLimit, userAuth},
	{http.MethodGet, "/{projectId}/secrets/counts", "getInsightsCounts", route.ReadLimit, userAuth},
	{http.MethodPost, "/{projectId}/secrets/reports", "createProjectSecretsAuditReport", route.WriteLimit, userAuth},
	{http.MethodGet, "/{projectId}/secrets/reports", "listProjectSecretsAuditReports", route.ReadLimit, userAuth},
	{http.MethodGet, "/{projectId}/secrets/reports/{reportId}", "getProjectSecretsAuditReport", route.ReadLimit, userAuth},
	{http.MethodDelete, "/{projectId}/secrets/reports/{reportId}", "deleteProjectSecretsAuditReport", route.WriteLimit, userAuth},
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
