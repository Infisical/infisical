package server

import (
	removedproduct "github.com/infisical/api/internal/domain/platform/removedproduct/handler"
)

func init() {
	RegisterDomain(Domain{
		Name: "platform/removedproduct",
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/ssh", removedproduct.Tombstone{Message: removedproduct.SSHMessage}.Register)
			w.Router.Route("/api/v1/ai/mcp", removedproduct.Tombstone{Message: removedproduct.MCPMessage}.Register)
		},
	})
}
