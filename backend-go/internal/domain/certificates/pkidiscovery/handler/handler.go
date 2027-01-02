// Package handler declares the PKI discovery job and certificate installation routes, mounted at
// /api/v1/cert-manager/discovery-jobs and /api/v1/cert-manager/installations. Network scanning, scan
// history and installation tracking are not ported, so every route answers 501 once the caller is
// authenticated.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

var modes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

type Handler struct{}

func New() *Handler { return &Handler{} }

type endpoint struct {
	method      string
	path        string
	operationID string
	description string
	limit       route.RateLimit
}

func register(r *route.Router, tag, what string, endpoints []endpoint) {
	for _, e := range endpoints {
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: e.method, Path: e.path, OperationID: e.operationID, Description: e.description,
			Tags: []string{tag}, RateLimit: e.limit, Auth: modes,
			Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
				return nil, errutil.NotImplemented("%s is not available yet.", what)
			},
		})
	}
}

// RegisterDiscoveryJobs mounts under /api/v1/cert-manager/discovery-jobs.
func (h *Handler) RegisterDiscoveryJobs(r *route.Router) {
	register(r, "PKI Discovery", "PKI discovery", []endpoint{
		{http.MethodGet, "/config", "getPkiDiscoveryConfig", "Get PKI discovery configuration limits and defaults", route.ReadLimit},
		{http.MethodPost, "/", "createPkiDiscovery", "Create a new PKI discovery configuration", route.WriteLimit},
		{http.MethodGet, "/", "listPkiDiscoveries", "List PKI discovery configurations", route.ReadLimit},
		{http.MethodGet, "/{discoveryId}", "getPkiDiscovery", "Get a PKI discovery configuration by ID", route.ReadLimit},
		{http.MethodPatch, "/{discoveryId}", "updatePkiDiscovery", "Update a PKI discovery configuration", route.WriteLimit},
		{http.MethodDelete, "/{discoveryId}", "deletePkiDiscovery", "Delete a PKI discovery configuration", route.WriteLimit},
		{http.MethodPost, "/{discoveryId}/scan", "triggerPkiDiscoveryScan", "Trigger a manual PKI discovery scan", route.WriteLimit},
		{http.MethodGet, "/{discoveryId}/latest-scan", "getPkiDiscoveryLatestScan", "Get the latest scan for a PKI discovery configuration", route.ReadLimit},
		{http.MethodGet, "/{discoveryId}/scans", "listPkiDiscoveryScans", "Get scan history for a PKI discovery configuration", route.ReadLimit},
	})
}

// RegisterInstallations mounts under /api/v1/cert-manager/installations.
func (h *Handler) RegisterInstallations(r *route.Router) {
	register(r, "PKI Installations", "PKI certificate installations", []endpoint{
		{http.MethodGet, "/", "listPkiInstallations", "List PKI certificate installations", route.ReadLimit},
		{http.MethodGet, "/{installationId}", "getPkiInstallation", "Get a PKI certificate installation by ID with linked certificates", route.ReadLimit},
		{http.MethodPatch, "/{installationId}", "updatePkiInstallation", "Update a PKI certificate installation", route.WriteLimit},
		{http.MethodDelete, "/{installationId}", "deletePkiInstallation", "Delete a PKI certificate installation", route.WriteLimit},
	})
}
