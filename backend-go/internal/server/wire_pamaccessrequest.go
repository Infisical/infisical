package server

import (
	"context"

	"github.com/infisical/api/internal/domain/pam/accessrequest/handler"
)

func init() {
	var h *handler.Handler
	RegisterDomain(Domain{
		Name: "pam/accessrequest",
		Build: func(_ context.Context, w *Wiring) error {
			h = handler.New(pamProjectMiddleware(w))
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pam/access-requests", h.Register)
		},
	})
}
