package server

import (
	"context"

	agentvaultstore "github.com/infisical/api/internal/domain/agentvault/agentvault/store"
	granthandler "github.com/infisical/api/internal/domain/agentvault/grant/handler"
	grantmodels "github.com/infisical/api/internal/domain/agentvault/grant/models"
	grantservice "github.com/infisical/api/internal/domain/agentvault/grant/service"
	grantstore "github.com/infisical/api/internal/domain/agentvault/grant/store"
	memberstore "github.com/infisical/api/internal/domain/agentvault/member/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *granthandler.Handler
	RegisterDomain(Domain{
		Name: "agentvault/grant",
		Build: func(ctx context.Context, w *Wiring) error {
			members := memberstore.NewPostgres(pgtx.PoolConn(w.Infra.DB))
			svc := grantservice.New(ctx, w.Logger, &grantservice.Deps{
				Grants: grantstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) grantservice.Stores {
					return grantservice.Stores{Grants: grantstore.NewPostgres(c), Values: memberstore.NewPostgres(c)}
				}),
				Access:     agentVaultAccess{w},
				Candidates: members,
				Names:      members,
			})
			handler = granthandler.New(svc, agentVaultGrantProjects{agentVaultAccess{w}}, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/agent-vault", handler.Register)
		},
	})
}

type agentVaultGrantProjects struct{ access agentVaultAccess }

func (p agentVaultGrantProjects) ResolveGrantProject(ctx context.Context, actor *auth.Identity, kind grantmodels.Kind, id string) (string, error) {
	resource := agentvaultstore.ResourceSkill
	if kind == grantmodels.KindService {
		resource = agentvaultstore.ResourceService
	}
	return p.access.svc().ResolveFromResource(ctx, actor, resource, id)
}
