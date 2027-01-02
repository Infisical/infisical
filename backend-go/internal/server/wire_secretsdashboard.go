package server

import (
	"context"

	dashboardhandler "github.com/infisical/api/internal/domain/secretsmanager/secretsdashboard/handler"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// TODO(port): secrets-crud, secret-folders-imports and secret-approvals-sharing adapters; the routes
// answer 501 until those services exist.
func init() {
	handler := dashboardhandler.New()
	RegisterDomain(Domain{
		Name:  "secretsmanager/secretsdashboard",
		Build: func(context.Context, *Wiring) error { return nil },
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/dashboard", handler.RegisterDashboard)
			w.Router.Route("/api/v1/secrets", handler.RegisterSecretAccessList)
			w.Router.Route("/api/v1/shared-secrets/requests", func(r *route.Router) { handler.RegisterSecretRequests(r) })
		},
	})
}
