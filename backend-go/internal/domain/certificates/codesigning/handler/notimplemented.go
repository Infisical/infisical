package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type pendingRoute struct {
	method, path, operationID string
	rateLimit                 route.RateLimit
	auth                      []auth.AuthMode
	hidden                    bool
}

var (
	readModes  = []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth}
	writeModes = []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken}
)

// pendingRoutes are the signer routes the Go backend does not serve yet. Each answers 501 with its TS operationId,
// auth modes and rate limit, so clients get a clear error instead of a 404.
var pendingRoutes = []pendingRoute{
	{http.MethodPost, "/", "createSigner", route.WriteLimit, readModes, false},
	{http.MethodPost, "/{signerId}/issuance/check", "checkSignerIssuance", route.WriteLimit, readModes, false},
	{http.MethodDelete, "/{signerId}", "deleteSigner", route.WriteLimit, readModes, false},
	{http.MethodPost, "/{signerId}/sign", "signData", route.WriteLimit, readModes, false},
	{http.MethodGet, "/{signerId}/public-key", "getSignerPublicKey", route.ReadLimit, readModes, false},
	{http.MethodPost, "/{signerId}/certificate/reissue", "reissueSignerCertificate", route.WriteLimit, readModes, false},
	{http.MethodPost, "/{signerId}/certificate/renew", "renewSignerCertificate", route.WriteLimit, readModes, false},
	{http.MethodPost, "/{signerId}/certificate/revoke", "revokeSignerCertificate", route.WriteLimit, readModes, false},
	{http.MethodPost, "/check-certificate-import", "checkSignerCertificateImport", route.WriteLimit, []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeOAuth}, true},
	{http.MethodPost, "/{signerId}/certificate/import", "importSignerCertificate", route.WriteLimit, readModes, false},
	{http.MethodGet, "/{signerId}/certificate", "exportSignerCertificate", route.ReadLimit, readModes, false},
	{http.MethodGet, "/{signerId}/approval-policy", "getSignerApprovalPolicy", route.ReadLimit, readModes, false},
	{http.MethodPut, "/{signerId}/approval-policy", "updateSignerApprovalPolicy", route.WriteLimit, writeModes, false},
	{http.MethodGet, "/activity-trend", "getSigningActivityTrend", route.ReadLimit, readModes, true},
	{http.MethodGet, "/activity-by-signer", "getSigningActivityBySigner", route.ReadLimit, readModes, true},
	{http.MethodGet, "/{signerId}/requests", "listSignerRequests", route.ReadLimit, readModes, false},
	{http.MethodPost, "/{signerId}/requests", "requestToSign", route.WriteLimit, readModes, false},
	{http.MethodPost, "/{signerId}/requests/pre-approve", "preApproveSigning", route.WriteLimit, readModes, false},
	{http.MethodPost, "/{signerId}/requests/{requestId}/revoke", "revokeSignerRequest", route.WriteLimit, readModes, false},
	{http.MethodGet, "/{signerId}/users", "listSignerUserMembers", route.ReadLimit, readModes, false},
	{http.MethodPost, "/{signerId}/users", "addSignerUserMembers", route.WriteLimit, writeModes, false},
	{http.MethodPatch, "/{signerId}/users/{userId}", "updateSignerUserRole", route.WriteLimit, writeModes, false},
	{http.MethodDelete, "/{signerId}/users/{userId}", "removeSignerUserMember", route.WriteLimit, writeModes, false},
	{http.MethodGet, "/{signerId}/effective-users", "listSignerEffectiveUserMembers", route.ReadLimit, readModes, false},
	{http.MethodGet, "/{signerId}/identities", "listSignerIdentityMembers", route.ReadLimit, readModes, false},
	{http.MethodPost, "/{signerId}/identities", "addSignerIdentityMember", route.WriteLimit, writeModes, false},
	{http.MethodPatch, "/{signerId}/identities/{identityId}", "updateSignerIdentityRole", route.WriteLimit, writeModes, false},
	{http.MethodDelete, "/{signerId}/identities/{identityId}", "removeSignerIdentityMember", route.WriteLimit, writeModes, false},
	{http.MethodGet, "/{signerId}/effective-identities", "listSignerEffectiveIdentityMembers", route.ReadLimit, readModes, false},
	{http.MethodGet, "/{signerId}/groups", "listSignerGroupMembers", route.ReadLimit, readModes, false},
	{http.MethodPost, "/{signerId}/groups", "addSignerGroupMember", route.WriteLimit, writeModes, false},
	{http.MethodPatch, "/{signerId}/groups/{groupId}", "updateSignerGroupRole", route.WriteLimit, writeModes, false},
	{http.MethodDelete, "/{signerId}/groups/{groupId}", "removeSignerGroupMember", route.WriteLimit, writeModes, false},
}

func (h *Handler) registerNotImplemented(r *route.Router) {
	for _, p := range pendingRoutes {
		operationID := p.operationID
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: p.method, Path: p.path, OperationID: operationID, Tags: tags,
			RateLimit: p.rateLimit, Auth: route.Auth(p.auth...), Hidden: p.hidden,
			Handler: func(ctx context.Context, _ *route.Empty) (*route.Empty, error) {
				return nil, errutil.NotImplemented("The %s route is not available in this server yet", operationID)
			},
		})
	}
}
