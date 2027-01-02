// Package handler answers the URL prefixes of removed products with 410 Gone.
//
// The SSH and Agent Sentinel (AI MCP) products were removed, but shipped clients still call their
// endpoints (the CLI's `infisical ssh` commands, MCP clients). A bare 404 gives those users no hint
// the product is gone, so the old prefixes explain it instead. The routes are public on purpose:
// they must reach clients whose tokens are expired, and apiauth skips token injection for them.
package handler

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/requestid"
)

const (
	SSHMessage = "The Infisical SSH product has been removed. SSH host access is now available through Infisical PAM (https://infisical.com/docs/documentation/platform/pam/overview). If you are using 'infisical ssh' CLI commands, upgrade to the latest CLI version."
	MCPMessage = "The Infisical Agent Sentinel (MCP) product has been removed. See Agent Proxy for agent traffic management (https://infisical.com/docs/documentation/platform/agent-proxy/overview)."
)

// Tombstone answers every method and sub-path under its mount prefix with 410 and Message.
type Tombstone struct {
	Message string
}

type goneRes struct {
	reqID   string
	message string
}

func (g *goneRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	body, err := json.Marshal(struct {
		ReqID      string `json:"reqId"`
		StatusCode int    `json:"statusCode"`
		Error      string `json:"error"`
		Message    string `json:"message"`
	}{g.reqID, http.StatusGone, "Gone", g.message})
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusGone)
	_, err = w.Write(body)
	return err
}

func (t Tombstone) Register(r *route.Router) {
	methods := []string{http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete}
	for _, path := range []string{"/", "/*"} {
		for _, method := range methods {
			route.Register(r, route.Route[route.Empty, goneRes]{
				Method:    method,
				Path:      path,
				Hidden:    true,
				RateLimit: route.ReadLimit,
				Handler: func(ctx context.Context, _ *route.Empty) (*goneRes, error) {
					return &goneRes{reqID: requestid.FromContext(ctx), message: t.Message}, nil
				},
			})
		}
	}
}
