package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// pendingRoute is a certificate route whose behavior is not ported yet; it answers 501 rather than
// pretending to succeed.
type pendingRoute struct {
	Method      string
	Path        string
	OperationID string
	RateLimit   route.RateLimit
	Auth        route.AuthSpec
}

var (
	jwtAndIdentity  = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	jwtAndOAuth     = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	pendingV1Routes = []pendingRoute{
		{http.MethodPost, "/", "createCertificate", route.WriteLimit, jwtAndIdentity},
		{http.MethodGet, "/certificate-requests/{requestId}", "getCertificateRequest", route.ReadLimit, allModes},
		{http.MethodPost, "/certificate-requests/{requestId}/trigger-validation", "triggerCertificateRequestValidation", route.WriteLimit, allModes},
		{http.MethodGet, "/certificate-requests", "listCertificateRequests", route.ReadLimit, allModes},
		{http.MethodPost, "/certificate-requests/search", "searchCertificateRequests", route.ReadLimit, allModes},
		{http.MethodPost, "/search", "searchCertificates", route.ReadLimit, allModes},
		{http.MethodPost, "/certificate-requests/{requestId}/cancel", "cancelCertificateRequest", route.WriteLimit, allModes},
		{http.MethodPost, "/issue-certificate", "issueCertificate", route.WriteLimit, jwtAndIdentity},
		{http.MethodPost, "/sign-certificate", "signCertificate", route.WriteLimit, jwtAndIdentity},
		{http.MethodPost, "/order-certificate", "orderCertificate", route.WriteLimit, jwtAndIdentity},
		{http.MethodGet, "/{id}/renewal-preview", "getCertificateRenewalPreview", route.ReadLimit, jwtAndOAuth},
		{http.MethodPost, "/{id}/renew", "renewCertificate", route.WriteLimit, jwtAndIdentity},
		{http.MethodPatch, "/{id}/config", "updateCertificateRenewalConfig", route.WriteLimit, allModes},
		{http.MethodPatch, "/{id}", "updateCertificate", route.WriteLimit, allModes},
		{http.MethodPost, "/import-certificate", "importCertificate", route.WriteLimit, allModes},
		{http.MethodPost, "/{id}/revoke", "revokeCertificate", route.WriteLimit, allModes},
		{http.MethodDelete, "/{id}", "deleteCertificate", route.WriteLimit, allModes},
		{http.MethodPost, "/{id}/application", "assignCertificateToApplication", route.WriteLimit, jwtAndIdentity},
		{http.MethodPost, "/{id}/pkcs12", "exportCertificatePkcs12", route.WriteLimit, allModes},
	}
	pendingDeprecatedV1Routes = []pendingRoute{
		{http.MethodPost, "/issue-certificate", "", route.WriteLimit, allModes},
		{http.MethodPost, "/import-certificate", "", route.WriteLimit, allModes},
		{http.MethodPost, "/sign-certificate", "", route.WriteLimit, allModes},
		{http.MethodPost, "/{serialNumber}/revoke", "", route.WriteLimit, allModes},
		{http.MethodDelete, "/{serialNumber}", "", route.WriteLimit, allModes},
		{http.MethodPost, "/{serialNumber}/pkcs12", "", route.WriteLimit, jwtAndOAuth},
	}
	pendingDeprecatedV3Routes = []pendingRoute{
		{http.MethodPost, "/issue-certificate", "", route.WriteLimit, allModes},
		{http.MethodPost, "/sign-certificate", "", route.WriteLimit, allModes},
		{http.MethodPost, "/order-certificate", "", route.WriteLimit, allModes},
		{http.MethodPost, "/{certificateId}/renew", "", route.WriteLimit, allModes},
		{http.MethodPatch, "/{certificateId}/config", "", route.WriteLimit, allModes},
	}
)

func registerPending(r *route.Router, routes []pendingRoute) {
	for _, p := range routes {
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: p.Method, Path: p.Path, OperationID: p.OperationID, Tags: tags, RateLimit: p.RateLimit, Auth: p.Auth,
			Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
				return nil, errutil.NotImplemented("%s %s is not available in this server yet", p.Method, p.Path)
			},
		})
	}
}

// RegisterDeprecatedV3 mounts the routes under /api/v3/pki/certificates.
func (h *Handler) RegisterDeprecatedV3(r *route.Router) {
	registerPending(r, pendingDeprecatedV3Routes)
}
