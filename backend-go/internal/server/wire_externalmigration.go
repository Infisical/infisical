package server

import (
	"context"

	emhandler "github.com/infisical/api/internal/domain/platform/externalmigration/handler"
	emservice "github.com/infisical/api/internal/domain/platform/externalmigration/service"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/platform/auth"
)

func init() {
	RegisterDomain(Domain{
		Name: "platform/external-migration",
		Mount: func(w *Wiring) {
			svc := emservice.New(&emservice.Deps{OrgRoles: externalMigrationOrgRoles{w}})
			w.Router.Route("/api/v3/external-migration", emhandler.New(svc).Register)
		},
	})
}

type externalMigrationOrgRoles struct{ w *Wiring }

func (o externalMigrationOrgRoles) IsOrgAdmin(ctx context.Context, actor *auth.Identity) (bool, error) {
	perm, err := Resolve[*orgpermission.Service](o.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	if err != nil {
		return false, err
	}
	return perm.HasRole(orgpermission.RoleAdmin), nil
}
