package server

import (
	"context"

	datasourcehandler "github.com/infisical/api/internal/domain/secretscanning/datasource/handler"
	datasourcemodels "github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	datasourceservice "github.com/infisical/api/internal/domain/secretscanning/datasource/service"
	datasourcestore "github.com/infisical/api/internal/domain/secretscanning/datasource/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *datasourcehandler.Handler
	RegisterDomain(Domain{
		Name: "secretscanning/datasource",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := datasourceservice.New(ctx, w.Logger, &datasourceservice.Deps{
				Store:      datasourcestore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission: secretScanningPermission{w.Services.Platform.Permission},
				Plan:       secretScanningPlan{w},
				Projects:   secretScanningProjects{w},
			})
			handler = datasourcehandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v2/secret-scanning", func(r *route.Router) { handler.Register(r) })
			for _, typ := range []datasourcemodels.Type{datasourcemodels.TypeGitHub, datasourcemodels.TypeGitLab, datasourcemodels.TypeBitbucket} {
				w.Router.Route("/api/v2/secret-scanning/data-sources/"+string(typ), func(r *route.Router) {
					handler.RegisterProvider(r, typ)
					registerUnported(r, secretScanningProviderRoutes(typ.DisplayName()), "Secret Scanning "+typ.DisplayName()+" Data Sources")
				})
			}
		},
	})
}

func (p secretScanningPermission) AssertDataSources(ctx context.Context, actor *auth.Identity, projectID string, action datasourceservice.Action) error {
	return p.assert(ctx, actor, projectID, string(action), project.SubSecretScanningDataSources)
}
