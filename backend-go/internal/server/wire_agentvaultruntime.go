package server

import (
	"context"

	"github.com/infisical/api/internal/domain/agentvault/unported"
)

// The Agent Vault runtime routes not ported yet answer 501 under their TS paths and operationIds.
func init() {
	RegisterDomain(Domain{
		Name:  "agentvault/runtime-unported",
		Build: func(context.Context, *Wiring) error { return nil },
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/agent-vault/sessions", unported.RegisterSessions)
			w.Router.Route("/api/v1/agent-vault/session", unported.RegisterSessionToken)
			w.Router.Route("/api/v1/agent-vault/proxy", unported.RegisterProxyAgent)
			w.Router.Route("/api/v1/agent-vault/mcp-gateways", unported.RegisterMcpGateways)
			w.Router.Route("/api/v1/agent-vault/oauth", unported.RegisterOauth)
			w.Router.Route("/api/v1/agent-vault/mcp", unported.RegisterMcp)
			unported.RegisterRoot(w.Router)
		},
	})
}
