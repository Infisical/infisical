package server

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	instancehandler "github.com/infisical/api/internal/domain/secretscanning/instance/handler"
	instanceservice "github.com/infisical/api/internal/domain/secretscanning/instance/service"
	instancestore "github.com/infisical/api/internal/domain/secretscanning/instance/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// SecretScanningInstanceServiceName resolves the organization's Secret Scanning project for the other
// secret scanning capabilities.
const SecretScanningInstanceServiceName = "secretscanning/instance"

func init() {
	var handler *instancehandler.Handler
	RegisterDomain(Domain{
		Name: SecretScanningInstanceServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := instanceservice.New(ctx, w.Logger, &instanceservice.Deps{
				Store: instancestore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) instanceservice.Stores {
					return instanceservice.Stores{Projects: instancestore.NewPostgres(c)}
				}),
				OrgAccess: secretScanningOrgAccess{w},
			})
			Provide(w, SecretScanningInstanceServiceName, svc)
			handler = instancehandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v2/secret-scanning", func(r *route.Router) { handler.Register(r) })
		},
	})
}

type secretScanningOrgAccess struct{ w *Wiring }

func (a secretScanningOrgAccess) AssertOrgAccess(ctx context.Context, actor *auth.Identity) error {
	_, err := Resolve[*orgpermission.Service](a.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	return err
}
