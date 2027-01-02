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
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) memberservice.Stores {
					return memberservice.Stores{Members: memberstore.NewPostgres(c)}
				}),
				Access:     access,
				Privileges: orgPrivilegeSystem{db: w.Infra.DB},
			})
			handler = memberhandler.New(svc, access, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/agent-vault/members", handler.Register)
		},
	})
}
