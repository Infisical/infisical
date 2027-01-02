package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type unportedReq struct {
	PolicyType string `path:"policyType"`
}

type unportedIDReq struct {
	PolicyType string `path:"policyType"`
	ID         string `path:"id" validate:"uuid"`
}

func notPorted(what string) error {
	return errutil.NotImplemented("%s is not available yet", what)
}

// registerUnported declares the request, grant, policy-match and auto-approval routes with the path, auth
// and rate limit they have in the TypeScript backend. Their use cases are not ported: each answers 501.
func (h *Handler) registerUnported(r *route.Router) {
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"Approval Policies"}

	byType := func(method, path, operationID, description string, limit route.RateLimit, spec route.AuthSpec) {
		route.Register(r, route.Route[unportedReq, route.Empty]{
			Method: method, Path: path, OperationID: operationID, Description: description, Tags: tags, RateLimit: limit, Auth: spec,
			Handler: func(ctx context.Context, req *unportedReq) (*route.Empty, error) {
				if _, err := h.routesFor(ctx, req.PolicyType); err != nil {
					return nil, err
				}
				return nil, notPorted(description)
			},
		})
	}
	byID := func(method, path, operationID, description string, limit route.RateLimit, spec route.AuthSpec) {
		route.Register(r, route.Route[unportedIDReq, route.Empty]{
			Method: method, Path: path, OperationID: operationID, Description: description, Tags: tags, RateLimit: limit, Auth: spec,
			Handler: func(ctx context.Context, req *unportedIDReq) (*route.Empty, error) {
				if err := h.policyRoutes(ctx, req.PolicyType); err != nil {
					return nil, err
				}
				return nil, notPorted(description)
			},
		})
	}

	byType(http.MethodGet, "/{policyType}/auto-approval/catalog", "getApprovalPolicyAutoApprovalCatalog", "Get auto-approval catalog", route.ReadLimit, manage)
	byType(http.MethodGet, "/{policyType}/auto-approval/options", "listApprovalPolicyAutoApprovalOptions", "List auto-approval options", route.ReadLimit, manage)
	byType(http.MethodGet, "/{policyType}/requests", "listApprovalRequests", "List approval requests", route.ReadLimit, read)
	byType(http.MethodPost, "/{policyType}/requests", "createApprovalRequest", "Create approval request", route.WriteLimit, manage)
	byType(http.MethodGet, "/{policyType}/grants", "listApprovalGrants", "List approval grants", route.ReadLimit, read)
	byType(http.MethodPost, "/{policyType}/check-policy-match", "checkApprovalPolicyMatch", "Check approval policy match", route.ReadLimit, manage)

	byID(http.MethodGet, "/{policyType}/requests/{id}", "getApprovalRequest", "Get approval request", route.ReadLimit, read)
	byID(http.MethodPost, "/{policyType}/requests/{id}/approve", "approveApprovalRequest", "Approve approval request", route.WriteLimit, read)
	byID(http.MethodPost, "/{policyType}/requests/{id}/break-glass", "breakGlassApprovalRequest", "Break-glass approval request", route.WriteLimit, read)
	byID(http.MethodPost, "/{policyType}/requests/{id}/reject", "rejectApprovalRequest", "Reject approval request", route.WriteLimit, read)
	byID(http.MethodPost, "/{policyType}/requests/{id}/cancel", "cancelApprovalRequest", "Cancel approval request", route.WriteLimit, manage)
	byID(http.MethodGet, "/{policyType}/grants/{id}", "getApprovalGrant", "Get approval grant", route.ReadLimit, read)
	byID(http.MethodPost, "/{policyType}/grants/{id}/revoke", "revokeApprovalGrant", "Revoke approval grant", route.WriteLimit, read)
}

// RegisterDelegated mounts the delegated approval routes; the caller supplies the /api/v1/delegated-approvals
// prefix. Neither use case is ported: both answer 501.
func (h *Handler) RegisterDelegated(r *route.Router) {
	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method: http.MethodGet, Path: "/options", OperationID: "listDelegatedApprovalOptions",
		Description: "List delegated approval options", Tags: []string{"Delegated Approvals"}, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
			return nil, notPorted("Listing delegated approval options")
		},
	})
	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method: http.MethodPost, Path: "/callback", OperationID: "handleDelegatedApprovalCallback", Hidden: true,
		RateLimit: route.PublicEndpointLimit,
		Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
			return nil, notPorted("The delegated approval callback")
		},
	})
}
