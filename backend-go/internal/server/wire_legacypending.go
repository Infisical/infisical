package server

import (
	externalmigration "github.com/infisical/api/internal/domain/platform/externalmigration/handler"
	mcp "github.com/infisical/api/internal/domain/platform/mcp/handler"
	insights "github.com/infisical/api/internal/domain/secretsmanager/insights/handler"
	integrationauth "github.com/infisical/api/internal/domain/secretsmanager/integrationauth/handler"
)

func init() {
	RegisterDomain(Domain{
		Name: "legacy-integrations-migration/pending",
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/integration-auth", integrationauth.Register)
			w.Router.Route("/api/v3/external-migration", externalmigration.Register)
			w.Router.Route("/api/v1/insights", insights.Register)
			w.Router.Route("/api/mcp", mcp.Register)
		},
	})
}
