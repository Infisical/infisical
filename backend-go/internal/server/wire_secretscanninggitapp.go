package server

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	gitapphandler "github.com/infisical/api/internal/domain/secretscanning/gitapp/handler"
	gitappservice "github.com/infisical/api/internal/domain/secretscanning/gitapp/service"
	gitappstore "github.com/infisical/api/internal/domain/secretscanning/gitapp/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *gitapphandler.Handler
	RegisterDomain(Domain{
		Name: "secretscanning/gitapp",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := gitappservice.New(ctx, w.Logger, &gitappservice.Deps{
				Store:        gitappstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission:   secretScanningOrgPermission{w},
				IsCloud:      w.Infra.Config.IsCloud,
				OrgWhitelist: w.Infra.Config.ParsedSecretScanningOrgWhitelist,
				GitAppSlug:   w.Infra.Config.SecretScanningGitAppSlug,
			})
			handler = gitapphandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/secret-scanning", func(r *route.Router) {
				handler.Register(r)
				registerUnported(r, legacySecretScanningRoutes, "Legacy Secret Scanning")
			})
		},
	})
}

type secretScanningOrgPermission struct{ w *Wiring }

func (p secretScanningOrgPermission) AssertSecretScanning(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, action gitappservice.Action) error {
	permission, err := Resolve[*orgpermission.Service](p.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, orgID, orgpermission.ScopeAny)
	if err != nil {
		return err
	}
	return permission.Assert(string(action), orgpermission.SubjectSecretScanning, nil)
}
