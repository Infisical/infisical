package server

import (
	"context"

	pamrolehandler "github.com/infisical/api/internal/domain/pam/permission/handler"
	pampermissionservice "github.com/infisical/api/internal/domain/pam/permission/service"
	pampermissionstore "github.com/infisical/api/internal/domain/pam/permission/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ProvidedPamPermission is the *pampermissionservice.Service that evaluates PAM folder and account roles.
const ProvidedPamPermission = "pam/permission"

func init() {
	RegisterDomain(Domain{
		Name: "pam/roles",
		Build: func(_ context.Context, w *Wiring) error {
			Provide(w, ProvidedPamPermission, pampermissionservice.New(&pampermissionservice.Deps{
				Store: pampermissionstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
			}))
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/pam/roles", pamrolehandler.Register) },
	})
}
