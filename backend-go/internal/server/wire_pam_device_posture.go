package server

import (
	"context"

	deviceposturehandler "github.com/infisical/api/internal/domain/pam/deviceposture/handler"
	devicepostureservice "github.com/infisical/api/internal/domain/pam/deviceposture/service"
	deviceposturestore "github.com/infisical/api/internal/domain/pam/deviceposture/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *deviceposturehandler.Handler
	RegisterDomain(Domain{
		Name: "pam/deviceposture",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			svc := devicepostureservice.New(ctx, w.Logger, &devicepostureservice.Deps{
				Store:    deviceposturestore.NewPostgres(pgtx.PoolConn(db)),
				Projects: pamAccountProjects{db: db},
			})
			handler = deviceposturehandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/pam/device-verifications", handler.Register) },
	})
}
