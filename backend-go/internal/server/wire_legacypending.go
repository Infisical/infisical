package server

import (
	mcp "github.com/infisical/api/internal/domain/platform/mcp/handler"
)

func init() {
	RegisterDomain(Domain{
		Name: "legacy-integrations-migration/pending",
		Mount: func(w *Wiring) {
			w.Router.Route("/api/mcp", mcp.Register)
		},
	})
}
