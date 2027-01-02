package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// The application member, enrollment and alert routes and the resource access routes are declared
// with their TS method, path, operationId, auth and rate limit, and answer 501 until they are ported.
// Spec: backend/src/server/routes/v1/pki-application-membership-routers,
// pki-application-enrollment-routers, pki-application-alert-router.ts.

type (
	appReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
	}
	appProfileReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		ProfileID     uuid.UUID `path:"profileId"`
	}
	appAlertReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		AlertID       uuid.UUID `path:"alertId"`
	}
)

type pendingRoute struct {
	method, path, operationID string
	rateLimit                 route.RateLimit
	auth                      route.AuthSpec
}

func registerPending[Req any](r *route.Router, mw []func(http.Handler) http.Handler, routes ...pendingRoute) {
	for _, p := range routes {
		operationID := p.operationID
		route.Register(r, route.Route[Req, route.Empty]{
			Method: p.method, Path: p.path, OperationID: operationID, Tags: tags,
			RateLimit: p.rateLimit, Auth: p.auth, Middleware: mw,
			Handler: func(context.Context, *Req) (*route.Empty, error) {
				return nil, errutil.NotImplemented("%s is not available yet", operationID)
			},
		})
	}
}

func (h *Handler) registerPending(r *route.Router, mw []func(http.Handler) http.Handler) {
	read, write := route.ReadLimit, route.WriteLimit
	get, post, put, patch, del := http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete

	registerPending[appReq](r, mw,
		pendingRoute{get, "/{applicationId}/alerts", "listPkiApplicationAlerts", read, authAll()},
		pendingRoute{post, "/{applicationId}/alerts", "createPkiApplicationAlert", write, authAll()},
	)
	registerPending[appAlertReq](r, mw,
		pendingRoute{patch, "/{applicationId}/alerts/{alertId}", "updatePkiApplicationAlert", write, authAll()},
		pendingRoute{del, "/{applicationId}/alerts/{alertId}", "deletePkiApplicationAlert", write, authAll()},
	)

	const enrollment = "/{applicationId}/profiles/{profileId}/enrollment"
	registerPending[appProfileReq](r, mw,
		pendingRoute{get, enrollment, "getPkiApplicationEnrollment", read, authAll()},
		pendingRoute{put, enrollment + "/api", "setPkiApplicationApiEnrollment", write, authAll()},
		pendingRoute{del, enrollment + "/api", "clearPkiApplicationApiEnrollment", write, authAll()},
		pendingRoute{put, enrollment + "/est", "setPkiApplicationEstEnrollment", write, authAll()},
		pendingRoute{del, enrollment + "/est", "clearPkiApplicationEstEnrollment", write, authAll()},
		pendingRoute{put, enrollment + "/acme", "setPkiApplicationAcmeEnrollment", write, authAll()},
		pendingRoute{del, enrollment + "/acme", "clearPkiApplicationAcmeEnrollment", write, authAll()},
		pendingRoute{post, enrollment + "/acme/eab/reveal", "revealPkiApplicationAcmeEabSecret", write, authNoOAuth()},
		pendingRoute{post, enrollment + "/acme/eab/rotate", "rotatePkiApplicationAcmeEabSecret", write, authNoOAuth()},
		pendingRoute{put, enrollment + "/scep", "setPkiApplicationScepEnrollment", write, authAll()},
		pendingRoute{del, enrollment + "/scep", "clearPkiApplicationScepEnrollment", write, authAll()},
		pendingRoute{put, enrollment + "/microsoft-autoenrollment", "setPkiApplicationMicrosoftAutoenrollmentEnrollment", write, authNoOAuth()},
		pendingRoute{del, enrollment + "/microsoft-autoenrollment", "clearPkiApplicationMicrosoftAutoenrollmentEnrollment", write, authAll()},
		pendingRoute{post, enrollment + "/microsoft-autoenrollment/reenroll", "reenrollPkiApplicationMicrosoftAutoenrollmentComputers", write, authAll()},
		pendingRoute{get, enrollment + "/microsoft-autoenrollment/service-principal", "getPkiApplicationMicrosoftAutoenrollmentServicePrincipal", read, authAll()},
	)
}
