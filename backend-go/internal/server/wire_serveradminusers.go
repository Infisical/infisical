package server

import (
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	useraccounthandler "github.com/infisical/api/internal/domain/platform/useraccount/handler"
	useraccountservice "github.com/infisical/api/internal/domain/platform/useraccount/service"
	useraccountstore "github.com/infisical/api/internal/domain/platform/useraccount/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	RegisterDomain(Domain{
		Name: "platform/serveradminusers",
		Mount: func(w *Wiring) {
			svc := useraccountservice.NewServerAdmins(&useraccountservice.ServerAdminDeps{
				Store:   useraccountstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				License: Resolve[*licenseservice.Service](w, licenseServiceName),
			})
			w.Router.Route("/api/v1/admin", useraccounthandler.NewServerAdmin(svc).Register)
		},
	})
}
