package server

import (
	"context"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"

	accesshandler "github.com/infisical/api/internal/domain/agentvault/access/handler"
	accessservice "github.com/infisical/api/internal/domain/agentvault/access/service"
	accessstore "github.com/infisical/api/internal/domain/agentvault/access/store"
)

// AgentVaultAccessServiceName resolves the service that decides whether an organization may broker.
const AgentVaultAccessServiceName = "agentvault/access"

func init() {
	var handler *accesshandler.Handler
	RegisterDomain(Domain{
		Name: "agentvault/access",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := accessservice.New(ctx, w.Logger, &accessservice.Deps{
				License:   agentVaultLicense{w},
				Orgs:      identityAuthTemplateOrgs{db: w.Infra.DB},
				FreeUsage: accessstore.NewFreeUsageCache(w.Infra.KeyStore),
			})
			Provide(w, AgentVaultAccessServiceName, svc)
			handler = accesshandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/agent-vault/settings", handler.Register)
		},
	})
}

type agentVaultLicense struct{ w *Wiring }

func (l agentVaultLicense) service() *licenseservice.Service {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName)
}

func (l agentVaultLicense) IsCloud() bool { return l.service().InstanceEntitlements().IsCloud() }

func (l agentVaultLicense) GetPlan(ctx context.Context, orgID string) *licensemodels.Plan {
	return l.service().GetPlan(ctx, orgID)
}
