// Package handler declares the legacy secret-manager approval surfaces (secret approval policies, change
// requests, access approval policies and requests) whose services are not ported yet. Each route keeps the TS
// method, path, operationId, auth modes and rate-limit bucket so clients and the OpenAPI spec line up, and
// answers 501 until the capability lands.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type unportedRoute struct {
	method, path, operationID, description string
	limit                                  route.RateLimit
	auth                                   route.AuthSpec
	hidden                                 bool
}

func register(r *route.Router, routes []unportedRoute) {
	for _, rt := range routes {
		description := rt.description
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: rt.method, Path: rt.path, OperationID: rt.operationID, Description: description,
			RateLimit: rt.limit, Auth: rt.auth, Hidden: rt.hidden,
			Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
				return nil, errutil.NotImplemented("%s is not available yet", description)
			},
		})
	}
}

var (
	jwtOnly        = route.Auth(auth.AuthModeJWT)
	jwtOAuth       = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	jwtIdentity    = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	jwtIdentityOAu = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

// RegisterSecretApprovalPolicies mounts under /api/v2/secret-approvals.
func RegisterSecretApprovalPolicies(r *route.Router) {
	register(r, []unportedRoute{
		{http.MethodPost, "/", "createSecretApprovalPolicy", "Create secret approval policy", route.WriteLimit, jwtIdentity, false},
		{http.MethodGet, "/board", "getSecretApprovalPolicyBoard", "Get secret approval policy board", route.ReadLimit, jwtOAuth, false},
		{http.MethodPatch, "/{sapId}", "updateSecretApprovalPolicy", "Update secret approval policy", route.WriteLimit, jwtIdentity, false},
		{http.MethodDelete, "/{sapId}", "deleteSecretApprovalPolicy", "Delete secret approval policy", route.WriteLimit, jwtIdentity, false},
		{http.MethodGet, "/", "listSecretApprovalPolicies", "List secret approval policies", route.ReadLimit, jwtOAuth, false},
		{http.MethodGet, "/{sapId}", "getSecretApprovalPolicy", "Get secret approval policy", route.ReadLimit, jwtIdentityOAu, false},
		{http.MethodGet, "/{sapId}/imports", "listSecretApprovalPolicyImports", "List secret approval policy imports", route.ReadLimit, jwtIdentityOAu, true},
	})
}

// RegisterDeprecatedSecretApprovalPolicies mounts under /api/v1/secret-approvals; the TS routes carry no operationId.
func RegisterDeprecatedSecretApprovalPolicies(r *route.Router) {
	register(r, []unportedRoute{
		{http.MethodPost, "/", "", "Create secret approval policy", route.WriteLimit, jwtIdentity, false},
		{http.MethodGet, "/board", "", "Get secret approval policy board", route.ReadLimit, jwtOAuth, false},
		{http.MethodPatch, "/{sapId}", "", "Update secret approval policy", route.WriteLimit, jwtIdentity, false},
		{http.MethodDelete, "/{sapId}", "", "Delete secret approval policy", route.WriteLimit, jwtIdentity, false},
		{http.MethodGet, "/", "", "List secret approval policies", route.ReadLimit, jwtOAuth, false},
		{http.MethodGet, "/{sapId}", "", "Get secret approval policy", route.ReadLimit, jwtIdentityOAu, false},
	})
}

// RegisterSecretApprovalRequests mounts under /api/v1/secret-approval-requests.
func RegisterSecretApprovalRequests(r *route.Router) {
	register(r, []unportedRoute{
		{http.MethodGet, "/", "listSecretApprovalRequests", "List secret approval requests", route.ReadLimit, jwtOAuth, false},
		{http.MethodGet, "/count", "getSecretApprovalRequestCount", "Count secret approval requests", route.ReadLimit, jwtOAuth, false},
		{http.MethodPost, "/batch/review", "batchReviewSecretApprovalRequests", "Batch review secret approval requests", ratelimit.BulkWriteLimit, jwtOnly, true},
		{http.MethodPost, "/batch/merge", "batchMergeSecretApprovalRequests", "Batch merge secret approval requests", ratelimit.BulkWriteLimit, jwtOnly, true},
		{http.MethodPost, "/{id}/merge", "mergeSecretApprovalRequest", "Merge secret approval request", route.WriteLimit, jwtOnly, false},
		{http.MethodPost, "/{id}/review", "reviewSecretApprovalRequest", "Review secret approval request", route.WriteLimit, jwtOnly, false},
		{http.MethodPost, "/{id}/auto-approval", "submitSecretApprovalRequestAutoApproval", "Submit secret approval request auto-approval", route.WriteLimit, jwtOnly, false},
		{http.MethodPost, "/{id}/status", "updateSecretApprovalRequestStatus", "Update secret approval request status", route.WriteLimit, jwtOnly, false},
		{http.MethodGet, "/{id}", "getSecretApprovalRequest", "Get secret approval request", route.ReadLimit, jwtIdentityOAu, false},
	})
}

// RegisterAccessApprovalPolicies mounts under /api/v1/access-approvals/policies.
func RegisterAccessApprovalPolicies(r *route.Router) {
	register(r, []unportedRoute{
		{http.MethodPost, "/", "createAccessApprovalPolicy", "Create access approval policy", route.WriteLimit, jwtIdentity, false},
		{http.MethodGet, "/", "listAccessApprovalPolicies", "List access approval policies", route.ReadLimit, jwtOAuth, false},
		{http.MethodGet, "/count", "getAccessApprovalPolicyCount", "Count access approval policies", route.NoLimit, jwtOAuth, false},
		{http.MethodPatch, "/{policyId}", "updateAccessApprovalPolicy", "Update access approval policy", route.WriteLimit, jwtIdentity, false},
		{http.MethodDelete, "/{policyId}", "deleteAccessApprovalPolicy", "Delete access approval policy", route.WriteLimit, jwtIdentity, false},
		{http.MethodGet, "/{policyId}", "getAccessApprovalPolicy", "Get access approval policy", route.ReadLimit, jwtIdentityOAu, false},
	})
}

// RegisterAccessApprovalRequests mounts under /api/v1/access-approvals/requests.
func RegisterAccessApprovalRequests(r *route.Router) {
	register(r, []unportedRoute{
		{http.MethodPost, "/", "createAccessApprovalRequest", "Create access approval request", route.WriteLimit, jwtOAuth, false},
		{http.MethodGet, "/count", "getAccessApprovalRequestCount", "Count access approval requests", route.NoLimit, jwtOAuth, false},
		{http.MethodGet, "/", "listAccessApprovalRequests", "List access approval requests", route.NoLimit, jwtOAuth, false},
		{http.MethodPost, "/{requestId}/review", "reviewAccessApprovalRequest", "Review access approval request", route.NoLimit, jwtOnly, false},
		{http.MethodPost, "/{requestId}/revoke", "revokeAccessApprovalRequest", "Revoke access approval request", route.WriteLimit, jwtOAuth, false},
		{http.MethodPost, "/{requestId}/retry-delegated-dispatch", "retryAccessApprovalRequestDelegatedDispatch", "Retry access approval request delegated dispatch", route.WriteLimit, jwtOnly, false},
		{http.MethodPost, "/{requestId}/cancel-delegated-dispatch", "cancelAccessApprovalRequest", "Cancel access approval request delegated dispatch", route.WriteLimit, jwtOnly, false},
		{http.MethodPatch, "/{requestId}", "updateAccessApprovalRequest", "Update access approval request", route.NoLimit, jwtOnly, false},
	})
}
