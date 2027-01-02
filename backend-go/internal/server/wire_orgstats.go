package server

import (
	"context"

	orgstatshandler "github.com/infisical/api/internal/domain/platform/orgstats/handler"
	orgstatsservice "github.com/infisical/api/internal/domain/platform/orgstats/service"
	orgstatsstore "github.com/infisical/api/internal/domain/platform/orgstats/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *orgstatshandler.Handler
	RegisterDomain(Domain{
		Name: "platform/orgstats",
		Build: func(ctx context.Context, w *Wiring) error {
			handler = orgstatshandler.New(orgstatsservice.New(ctx, w.Logger, &orgstatsservice.Deps{
				Store:    orgstatsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				KeyStore: w.Infra.KeyStore,
			}))
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/organizations", handler.Register) },
	})
}
