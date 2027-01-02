package server

import (
	"context"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/orgmembership/handler"
	"github.com/infisical/api/internal/domain/platform/orgmembership/service"
	"github.com/infisical/api/internal/domain/platform/orgmembership/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const orgMembershipServiceName = "platform/orgmembership"

func init() {
	var h *handler.Handler
	RegisterDomain(Domain{
		Name: orgMembershipServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := service.New(ctx, w.Logger, &service.Deps{Store: store.NewPostgres(conn), Groups: access.NewGroupsPostgres(conn),
				Tx: pgtx.NewRunner(w.Infra.DB, store.NewPostgres), Permissions: orgMembershipPermissions{w}})
			Provide(w, orgMembershipServiceName, svc)
			h = handler.New(svc, svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/organizations", h.Register) },
	})
}

type orgMembershipPermissions struct{ w *Wiring }

func (p orgMembershipPermissions) GetOrgPermission(ctx context.Context, a *auth.Identity, id uuid.UUID, scope orgpermission.ActionScope) (*orgpermission.Permission, error) {
	return Resolve[*orgpermission.Service](p.w, OrgPermissionServiceName).GetOrgPermission(ctx, a, id, scope)
}
func (p orgMembershipPermissions) HeldRolePermissions(ctx context.Context, id uuid.UUID, slugs []string) ([]orgpermission.RolePermission, error) {
	return Resolve[*orgpermission.Service](p.w, OrgPermissionServiceName).HeldRolePermissions(ctx, id, slugs)
}
