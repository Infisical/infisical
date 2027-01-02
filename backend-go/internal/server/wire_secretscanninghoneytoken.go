package server

import (
	"context"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	honeytokenhandler "github.com/infisical/api/internal/domain/secretscanning/honeytoken/handler"
	honeytokenservice "github.com/infisical/api/internal/domain/secretscanning/honeytoken/service"
	honeytokenstore "github.com/infisical/api/internal/domain/secretscanning/honeytoken/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *honeytokenhandler.Handler
	RegisterDomain(Domain{
		Name: "secretscanning/honeytoken",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := honeytokenservice.New(ctx, w.Logger, &honeytokenservice.Deps{
				Store:      honeytokenstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission: honeyTokenPermission{w.Services.Platform.Permission},
				Plan:       honeyTokenPlan{w},
			})
			handler = honeytokenhandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/honey-tokens", func(r *route.Router) {
				handler.Register(r)
				r.Route("/aws", func(r *route.Router) {
					registerUnported(r, honeyTokenConfigRoutes("Aws"), "Honey Token Configs")
					registerUnported(r, awsHoneyTokenRoutes, "Honey Tokens")
				})
				r.Route("/openai", func(r *route.Router) { registerUnported(r, openAIHoneyTokenRoutes, "Honey Tokens") })
				registerUnported(r, honeyTokenRoutes, "Honey Tokens")
			})
		},
	})
}

const honeyTokenSubject = "honey-tokens"

// honeyTokenPermission checks the secrets-manager permission TS reads through getSecretsPermission.
type honeyTokenPermission struct{ permission *permission.Service }

func (p honeyTokenPermission) AssertHoneyTokens(ctx context.Context, actor *auth.Identity, projectID string, action honeytokenservice.Action, fields map[string]any) error {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return err
	}
	return result.Permission.Rules.Assert(string(action), honeyTokenSubject, fields)
}

type honeyTokenPlan struct{ w *Wiring }

func (p honeyTokenPlan) HoneyTokenPlan(ctx context.Context, orgID uuid.UUID) (bool, *int) {
	plan := Resolve[*licenseservice.Service](p.w, licenseServiceName).GetPlan(ctx, orgID.String())
	return plan.Has(licensemodels.FeatureHoneyTokens), plan.Limit(licensemodels.LimitHoneyTokens)
}
