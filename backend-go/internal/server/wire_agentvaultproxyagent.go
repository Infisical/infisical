package server

import (
	"context"

	proxyagenthandler "github.com/infisical/api/internal/domain/agentvault/proxyagent/handler"
	proxyagentservice "github.com/infisical/api/internal/domain/agentvault/proxyagent/service"
	proxyagentstore "github.com/infisical/api/internal/domain/agentvault/proxyagent/store"
	"github.com/infisical/api/internal/domain/agentvault/unported"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *proxyagenthandler.Handler
	RegisterDomain(Domain{
		Name: "agentvault/proxyagent",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := proxyagentservice.New(ctx, w.Logger, &proxyagentservice.Deps{
				Proxies: proxyagentstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Keys:    agentVaultRootCaKeys{agentVaultKeys{w}},
				SiteURL: w.Infra.Config.SiteURL,
			})
			handler = proxyagenthandler.New(w.Logger, svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/agent-vault/proxy", func(r *route.Router) {
				handler.Register(r)
				unported.RegisterProxyAgent(r)
			})
		},
	})
}

type agentVaultRootCaKeys struct{ agentVaultKeys }

func (k agentVaultRootCaKeys) OpenRootCaKey(ctx context.Context, projectID string, sealed []byte) ([]byte, error) {
	cipher, err := Resolve[*kmsservice.DataKeys](k.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return cipher.Decrypt(sealed)
}
