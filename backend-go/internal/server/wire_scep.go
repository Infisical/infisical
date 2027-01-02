package server

import (
	"context"

	scephandler "github.com/infisical/api/internal/domain/certificates/scep/handler"
	scepservice "github.com/infisical/api/internal/domain/certificates/scep/service"
	scepstore "github.com/infisical/api/internal/domain/certificates/scep/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *scephandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/scep",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := scepservice.New(ctx, w.Logger, &scepservice.Deps{Store: scepstore.NewPostgres(pgtx.PoolConn(w.Infra.DB))})
			handler = scephandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/scep", handler.Register)
		},
	})
}
