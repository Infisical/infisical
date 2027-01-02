package server

import (
	"context"

	pkidiscoveryhandler "github.com/infisical/api/internal/domain/certificates/pkidiscovery/handler"
)

func init() {
	handler := pkidiscoveryhandler.New()
	RegisterDomain(Domain{
		Name:  "certificates/pkidiscovery",
		Build: func(context.Context, *Wiring) error { return nil },
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager/discovery-jobs", handler.RegisterDiscoveryJobs)
			w.Router.Route("/api/v1/cert-manager/installations", handler.RegisterInstallations)
		},
	})
}
