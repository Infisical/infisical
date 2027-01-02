package server

import (
	"context"

	findinghandler "github.com/infisical/api/internal/domain/secretscanning/finding/handler"
	findingservice "github.com/infisical/api/internal/domain/secretscanning/finding/service"
	findingstore "github.com/infisical/api/internal/domain/secretscanning/finding/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *findinghandler.Handler
	RegisterDomain(Domain{
		Name: "secretscanning/finding",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := findingservice.New(ctx, w.Logger, &findingservice.Deps{
				Store:      findingstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx:         pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) findingstore.Store { return findingstore.NewPostgres(c) }),
				Permission: secretScanningPermission{w.Services.Platform.Permission},
				Plan:       secretScanningPlan{w},
				Projects:   secretScanningProjects{w},
			})
			handler = findinghandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v2/secret-scanning", func(r *route.Router) { handler.Register(r) })
		},
	})
}

func (p secretScanningPermission) AssertFindings(ctx context.Context, actor *auth.Identity, projectID string, action findingservice.Action) error {
	return p.assert(ctx, actor, projectID, string(action), project.SubSecretScanningFindings)
}
