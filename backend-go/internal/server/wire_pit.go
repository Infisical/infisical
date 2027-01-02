package server

import (
	pithandler "github.com/infisical/api/internal/domain/secretsmanager/pit/handler"
)

func init() {
	RegisterDomain(Domain{
		Name: "secretsmanager/pit",
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pit", pithandler.RegisterPIT)
			w.Router.Route("/api/v1/secret/{secretId}/secret-versions", pithandler.RegisterSecretVersionsV1)
			w.Router.Route("/api/v2/secret-versions", pithandler.RegisterSecretVersionsV2)
		},
	})
}
