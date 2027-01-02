// Package handler declares the Infisical MCP server endpoint at /api/mcp.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// NotImplementedMessage answers every route of this package until it is ported.
const NotImplementedMessage = "The Infisical MCP server is not yet supported by this server"

type pendingRoute struct {
	method      string
	path        string
	operationID string
	rateLimit   route.RateLimit
	auth        route.AuthSpec
}

var (
	publicRoute = route.AuthSpec{}
)

// TODO(port): legacy-integrations-migration — these routes are declared with their TS method, path,
// operationId, auth and rate limit, and refuse with 501 until their behavior is ported.
var pending = []pendingRoute{
	{http.MethodGet, "/", "mcpEndpoint", route.WriteLimit, publicRoute},
	{http.MethodPost, "/", "mcpEndpoint", route.WriteLimit, publicRoute},
	{http.MethodDelete, "/", "mcpEndpoint", route.WriteLimit, publicRoute},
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
