package server

import (
	"context"

	dashboardhandler "github.com/infisical/api/internal/domain/secretsmanager/secretsdashboard/handler"
)

// TODO(port): secrets-crud, secret-folders-imports adapters; the routes
// answer 501 until those services exist.
func init() {
	handler := dashboardhandler.New()
	RegisterDomain(Domain{
		Name:  "secretsmanager/secretsdashboard",
		Build: func(context.Context, *Wiring) error { return nil },
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/dashboard", handler.RegisterDashboard)
			w.Router.Route("/api/v1/secrets", handler.RegisterSecretAccessList)
		},
	})
}
