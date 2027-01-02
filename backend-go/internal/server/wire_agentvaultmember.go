package server

import (
	"context"

	memberhandler "github.com/infisical/api/internal/domain/agentvault/member/handler"
	memberservice "github.com/infisical/api/internal/domain/agentvault/member/service"
	memberstore "github.com/infisical/api/internal/domain/agentvault/member/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *memberhandler.Handler
	RegisterDomain(Domain{
		Name: "agentvault/member",
		Build: func(ctx context.Context, w *Wiring) error {
			access := agentVaultAccess{w}
			svc := memberservice.New(ctx, w.Logger, &memberservice.Deps{
				Members: memberstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Access:  access,
			})
			handler = memberhandler.New(svc, access)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/agent-vault/members", handler.Register)
		},
	})
}
