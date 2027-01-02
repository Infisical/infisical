package server

import (
	"context"

	avhandler "github.com/infisical/api/internal/domain/agentvault/agentvault/handler"
)

// TODO(port): agent-vault-core — each capability's wire file takes its routes over from the pending list.
func init() {
	RegisterDomain(Domain{
		Name:  "agentvault/pending",
		Build: func(context.Context, *Wiring) error { return nil },
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/agent-vault", avhandler.RegisterPending) },
	})
}
