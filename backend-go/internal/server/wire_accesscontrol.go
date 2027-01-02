package server

import (
	"context"

	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accesscontrolstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ActorGrantsServiceName is the name scope owners Resolve the actor-grants service under.
const ActorGrantsServiceName = "platform/accesscontrol/actor-grants"

func init() {
	RegisterDomain(Domain{
		Name: "platform/accesscontrol",
		Build: func(_ context.Context, w *Wiring) error {
			Provide(w, ActorGrantsServiceName, accesscontrolservice.NewActorGrants(w.Logger, accesscontrolservice.ActorGrantsDeps{
				Grants:                   accesscontrolstore.NewGrantsPostgres(pgtx.PoolConn(w.Infra.DB)),
				Cache:                    w.Infra.KeyStore,
				FingerprintCheckInterval: accesscontrolservice.DefaultFingerprintCheckInterval,
			}))
			return nil
		},
	})
}
