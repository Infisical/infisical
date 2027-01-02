package server

import (
	"context"

	esthandler "github.com/infisical/api/internal/domain/certificates/est/handler"
	estservice "github.com/infisical/api/internal/domain/certificates/est/service"
	eststore "github.com/infisical/api/internal/domain/certificates/est/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *esthandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/est",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := estservice.New(ctx, w.Logger, &estservice.Deps{
				Store: eststore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
			})
			handler = esthandler.New(svc, w.Infra.Config.SSLClientCertificateHeaderKey)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/.well-known/est", handler.Register)
		},
	})
}
