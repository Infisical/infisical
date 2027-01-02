package server

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

// OrgPermissionServiceName is the name other domains Resolve the org permission service under.
const OrgPermissionServiceName = "platform/organizations/orgpermission"

func init() {
	RegisterDomain(Domain{
		Name: OrgPermissionServiceName,
		Build: func(_ context.Context, w *Wiring) error {
			Provide(w, OrgPermissionServiceName, orgpermission.NewService(orgpermission.Deps{
				Grants:          orgPermissionGrants{w},
				Roles:           orgPermissionRoles{w},
				PrivilegeSystem: orgPrivilegeSystem{db: w.Infra.DB},
			}))
			return nil
		},
	})
}

// Access Control is built by its own wire file in an undefined order, so its services are resolved
// when first used.
type orgPermissionGrants struct{ w *Wiring }

func (g orgPermissionGrants) Get(ctx context.Context, actor accesscontrol.Actor, scope accesscontrol.Scope) (accesscontrol.ActorGrants, error) {
	return Resolve[*accesscontrolservice.ActorGrants](g.w, ActorGrantsServiceName).Get(ctx, actor, scope)
}

type orgPermissionRoles struct{ w *Wiring }

func (r orgPermissionRoles) Resolve(ctx context.Context, owner accesscontrol.RoleOwner, slugs, builtInSlugs []string, ignoreUnresolved bool) ([]accesscontrolservice.ResolvedRole, error) {
	return Resolve[*accesscontrolservice.Roles](r.w, RolesServiceName).Resolve(ctx, owner, slugs, builtInSlugs, ignoreUnresolved)
}

// orgPrivilegeSystem reads the flag from the organization row. The TS backend takes it from the
// actor context built once per request; the Go actor does not carry it yet.
type orgPrivilegeSystem struct{ db pg.DB }

func (p orgPrivilegeSystem) UsesNewPrivilegeSystem(ctx context.Context, orgID uuid.UUID) (bool, error) {
	var usesNew bool
	err := p.db.Replica().QueryRow(ctx,
		`SELECT "shouldUseNewPrivilegeSystem" FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": orgID}).Scan(&usesNew)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load organization").WithErrf("orgPrivilegeSystem(orgId=%s): %w", orgID, err)
	}
	return usesNew, nil
}
