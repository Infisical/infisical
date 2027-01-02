package server

import (
	"context"

	pamrolehandler "github.com/infisical/api/internal/domain/pam/permission/handler"
)

func init() {
	RegisterDomain(Domain{
		Name:  "pam/roles",
		Build: func(context.Context, *Wiring) error { return nil },
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/pam/roles", pamrolehandler.Register) },
	})
}
