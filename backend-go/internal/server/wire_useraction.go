package server

import (
	"context"

	useractionhandler "github.com/infisical/api/internal/domain/platform/useraction/handler"
	useractionservice "github.com/infisical/api/internal/domain/platform/useraction/service"
	useractionstore "github.com/infisical/api/internal/domain/platform/useraction/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const UserActionServiceName = "platform/useraction"

func init() {
	var handler *useractionhandler.Handler
	RegisterDomain(Domain{
		Name: UserActionServiceName,
		Build: func(_ context.Context, w *Wiring) error {
			svc := useractionservice.New(&useractionservice.Deps{
				Store: useractionstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) useractionservice.Stores {
					return useractionservice.Stores{Actions: useractionstore.NewPostgres(conn)}
				}),
			})
			Provide(w, UserActionServiceName, svc)
			handler = useractionhandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/user-action", handler.Register)
		},
	})
}
