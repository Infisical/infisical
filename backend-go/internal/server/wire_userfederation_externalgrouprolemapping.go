package server

import (
	"context"
	"slices"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	mappinghandler "github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/handler"
	mappingservice "github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/service"
	mappingstore "github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/store"
	ssoservice "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ExternalGroupRoleMappings is the name other domains Resolve to ask whether an org role is mapped
// to a group (*mappingservice.Service).
const ExternalGroupRoleMappings = "platform/userfederation/externalgrouprolemapping"

func init() {
	var handler *mappinghandler.Handler
	RegisterDomain(Domain{
		Name: ExternalGroupRoleMappings,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := mappingservice.New(ctx, w.Logger, &mappingservice.Deps{
				Store:      mappingstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Runner:     pgtx.NewRunner(w.Infra.DB, mappingstore.NewPostgres),
				Permission: mappingPermission{w.Services.Platform.Permission},
				License:    mappingPlan{w},
				Roles:      orgCustomRoles{w.Infra.DB},
			})
			Provide(w, ExternalGroupRoleMappings, svc)
			handler = mappinghandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/scim/group-org-role-mappings", handler.Register)
		},
	})
}

type mappingPermission struct{ permission *permission.Service }

func (p mappingPermission) AssertScim(ctx context.Context, actor *auth.Identity, action mappingservice.Action) error {
	access := ssoservice.Access(string(action) + " scim")
	return ssoOrgPermission(p).AssertRootOrg(ctx, actor, actor.OrgID, access)
}

// AssertGrantBounds ports permission.assertBounds(member grant-privileges) for an org admin, who
// holds every org permission and so bounds every role.
// TODO(port): organizations — the boundary for an actor on a custom role needs the built-in org
// role permission sets, which are not on the base branch; until then such an actor gets a 501.
func (p mappingPermission) AssertGrantBounds(ctx context.Context, actor *auth.Identity, _ []mappingservice.BoundaryCheck) error {
	grants, _, err := p.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, actor.OrgID)
	if err != nil {
		return err
	}
	if slices.ContainsFunc(grants, func(g permission.OrgGrant) bool { return g.Role == "admin" }) {
		return nil
	}
	return errutil.NotImplemented("Changing group role mappings as a non-admin is not available on this server yet")
}

type mappingPlan struct{ w *Wiring }

func (l mappingPlan) HasRBAC(ctx context.Context, orgID uuid.UUID) (bool, error) {
	plan := Resolve[*licenseservice.Service](l.w, licenseServiceName).GetPlan(ctx, orgID.String())
	return plan.Has(licensemodels.FeatureRbac), nil
}

// orgCustomRoles ports roleService.listRoles({ orgId }) by reading the roles table.
// TODO(port): access-control — ask the role service once it is on the base branch.
type orgCustomRoles struct{ db pg.DB }

func (r orgCustomRoles) ListCustomRoles(ctx context.Context, orgID uuid.UUID) ([]mappingservice.CustomRole, error) {
	rows, err := r.db.Primary().Query(ctx, `SELECT id, slug FROM roles WHERE "orgId" = @orgId`, pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organization roles").WithErr(err)
	}
	roles, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (mappingservice.CustomRole, error) {
		var role mappingservice.CustomRole
		err := row.Scan(&role.ID, &role.Slug)
		return role, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organization roles").WithErr(err)
	}
	return roles, nil
}
