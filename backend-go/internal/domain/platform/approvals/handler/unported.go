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

func notPorted(what string) error {
	return errutil.NotImplemented("%s is not available yet", what)
}

func (h *Handler) registerUnported(r *route.Router) {
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"Approval Policies"}

	byType := func(method, path, operationID, description string, limit route.RateLimit, spec route.AuthSpec) {
		route.Register(r, route.Route[unportedReq, route.Empty]{
			Method: method, Path: path, OperationID: operationID, Description: description, Tags: tags, RateLimit: limit, Auth: spec,
			Handler: func(ctx context.Context, req *unportedReq) (*route.Empty, error) {
				routes, err := h.routesFor(ctx, req.PolicyType)
				if err != nil {
					return nil, err
				}
				if !routes.AutoApprovalOnly && !routes.AllowRequestCreation {
					return nil, routeNotFound(ctx)
				}
				return nil, notPorted(description)
			},
		})
	}

	byType(http.MethodGet, "/{policyType}/auto-approval/catalog", "getApprovalPolicyAutoApprovalCatalog", "Get auto-approval catalog", route.ReadLimit, manage)
	byType(http.MethodGet, "/{policyType}/auto-approval/options", "listApprovalPolicyAutoApprovalOptions", "List auto-approval options", route.ReadLimit, manage)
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
