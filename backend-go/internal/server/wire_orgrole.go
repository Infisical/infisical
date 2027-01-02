package server

import (
	"context"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	orgrolehandler "github.com/infisical/api/internal/domain/platform/orgrole/handler"
	orgroleservice "github.com/infisical/api/internal/domain/platform/orgrole/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

func init() {
	var handler *orgrolehandler.Handler
	RegisterDomain(Domain{
		Name: "platform/orgrole",
		Build: func(ctx context.Context, w *Wiring) error {
			adapters := orgRoleAdapters{w}
			svc := orgroleservice.New(ctx, w.Logger, &orgroleservice.Deps{
				Permissions: adapters, Roles: adapters, Plans: adapters,
				Mappings: orgRoleMappings{db: w.Infra.DB},
			})
			handler = orgrolehandler.New(svc, w.Services.Platform.AuditLog, adapters)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/organization", handler.Register)
		},
	})
}

// orgRoleAdapters resolves the services it needs on first use, so the build order does not matter.
type orgRoleAdapters struct{ w *Wiring }

func (a orgRoleAdapters) roles() *accesscontrolservice.Roles {
	return Resolve[*accesscontrolservice.Roles](a.w, RolesServiceName)
}

func (a orgRoleAdapters) GetOrgPermission(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, scope orgpermission.ActionScope) (*orgpermission.Permission, error) {
	return Resolve[*orgpermission.Service](a.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, orgID, scope)
}

func (a orgRoleAdapters) Create(ctx context.Context, in accesscontrolservice.CreateRoleInput) (*accesscontrol.Role, error) {
	return a.roles().Create(ctx, in)
}
func (a orgRoleAdapters) Update(ctx context.Context, owner accesscontrol.RoleOwner, id uuid.UUID, changes accesscontrol.RoleChanges) (*accesscontrol.Role, error) {
	return a.roles().Update(ctx, owner, id, changes)
}
func (a orgRoleAdapters) Delete(ctx context.Context, owner accesscontrol.RoleOwner, id uuid.UUID) (*accesscontrol.Role, error) {
	return a.roles().Delete(ctx, owner, id)
}
func (a orgRoleAdapters) List(ctx context.Context, owner accesscontrol.RoleOwner) ([]*accesscontrol.Role, error) {
	return a.roles().List(ctx, owner)
}
func (a orgRoleAdapters) FindByID(ctx context.Context, owner accesscontrol.RoleOwner, id uuid.UUID) (*accesscontrol.Role, error) {
	return a.roles().FindByID(ctx, owner, id)
}
func (a orgRoleAdapters) FindBySlug(ctx context.Context, owner accesscontrol.RoleOwner, slug string) (*accesscontrol.Role, error) {
	return a.roles().FindBySlug(ctx, owner, slug)
}

func (a orgRoleAdapters) GetPlan(ctx context.Context, orgID string) *licensemodels.Plan {
	return Resolve[*licenseservice.Service](a.w, licenseServiceName).GetPlan(ctx, orgID)
}
func (a orgRoleAdapters) GetResourceLimits(ctx context.Context, rootOrgID string) licensemodels.ResourceLimits {
	return Resolve[*licenseservice.Service](a.w, licenseServiceName).GetResourceLimits(ctx, rootOrgID)
}

var orgRoleTelemetryEvents = map[orgrolehandler.RoleChange]telemetrymodels.Event{
	orgrolehandler.RoleCreated: telemetrymodels.EventCustomRoleCreated,
	orgrolehandler.RoleUpdated: telemetrymodels.EventCustomRoleUpdated,
	orgrolehandler.RoleDeleted: telemetrymodels.EventCustomRoleDeleted,
}

func (a orgRoleAdapters) CustomRoleChanged(ctx context.Context, actor *auth.Identity, change orgrolehandler.RoleChange, properties map[string]any) {
	Resolve[*telemetryservice.Service](a.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: orgRoleTelemetryEvents[change], DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: actor.OrgID.String(), Properties: properties,
	})
}

// TODO(port): user-federation owns external_group_org_role_mappings; ask its service once it lands.
type orgRoleMappings struct{ db pg.DB }

func (m orgRoleMappings) IsRoleMapped(ctx context.Context, orgID, roleID uuid.UUID) (bool, error) {
	var mapped bool
	// Primary: a mapping made just before the delete must block it.
	err := m.db.Primary().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM external_group_org_role_mappings
		WHERE "orgId" = $1 AND "roleId" = $2)`, orgID, roleID).Scan(&mapped)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to check external group role mappings").WithErrf("orgRoleMappings.IsRoleMapped(orgId=%s): %w", orgID, err)
	}
	return mapped, nil
}
