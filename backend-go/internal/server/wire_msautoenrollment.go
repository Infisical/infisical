package server

import (
	"context"

	msaehandler "github.com/infisical/api/internal/domain/certificates/msautoenrollment/handler"
	msaeservice "github.com/infisical/api/internal/domain/certificates/msautoenrollment/service"
)

func init() {
	var handler *msaehandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/msautoenrollment",
		Build: func(ctx context.Context, w *Wiring) error {
			handler = msaehandler.New(msaeservice.New(ctx, w.Logger))
			return nil
		},
		Mount: func(w *Wiring) {
			handler.Register(w.Router)
		},
	})
}
