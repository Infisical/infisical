package server

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	orgmembershandler "github.com/infisical/api/internal/domain/platform/orgmembers/handler"
	orgmembersservice "github.com/infisical/api/internal/domain/platform/orgmembers/service"
	orgmembersstore "github.com/infisical/api/internal/domain/platform/orgmembers/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *orgmembershandler.Handler
	RegisterDomain(Domain{
		Name: "platform/orgmembers",
		Build: func(ctx context.Context, w *Wiring) error {
			handler = orgmembershandler.New(orgmembersservice.New(ctx, w.Logger, &orgmembersservice.Deps{
				Store:       orgmembersstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permissions: orgMembersPermissions{w},
				Now:         time.Now,
			}))
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v2/organizations", handler.Register)
			w.Router.Route("/api/v1/organization", handler.RegisterV1)
		},
	})
}

type orgMembersPermissions struct{ w *Wiring }

func (p orgMembersPermissions) GetOrgPermission(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, scope orgpermission.ActionScope) (*orgpermission.Permission, error) {
	return Resolve[*orgpermission.Service](p.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, orgID, scope)
}
