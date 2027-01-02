package server

import (
	"context"

	resourceauthservice "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	resourceauthstore "github.com/infisical/api/internal/domain/platform/resourceauth/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Resource auth has no routes of its own: the gateway, KMIP and Agent Vault
// domains Resolve "platform/resourceauth" and call it from theirs.
func init() {
	RegisterDomain(Domain{
		Name: "platform/resourceauth",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := resourceauthservice.New(ctx, w.Logger, &resourceauthservice.Deps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) resourceauthservice.Stores {
					return resourceauthservice.Stores{
						Bindings:         resourceauthstore.NewPostgresBindings(c),
						EnrollmentTokens: resourceauthstore.NewPostgresEnrollmentTokens(c),
					}
				}),
				AuthSecret: w.Infra.Config.AuthSecret,
			})
			Provide(w, "platform/resourceauth", svc)
			w.Services.Platform.ApiAuthenticator.SetCloudRegion(w.Infra.Config.InfisicalCloud, w.Infra.Config.InternalRegion)
			return nil
		},
	})
}
