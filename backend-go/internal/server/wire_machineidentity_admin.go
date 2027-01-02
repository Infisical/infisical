package server

import (
	"context"
	"errors"
	"github.com/google/uuid"

	"github.com/jackc/pgx/v5"

	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	mihandler "github.com/infisical/api/internal/domain/platform/machineidentity/handler"
	mimodels "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	miservice "github.com/infisical/api/internal/domain/platform/machineidentity/service"
	mistore "github.com/infisical/api/internal/domain/platform/machineidentity/store"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const identitySubject = "identity"

// newTokenAuthHandler wires the Token Auth administration routes.
func newAuthMethodAdmin(w *Wiring, tokens *miservice.AccessTokens) *miservice.AuthMethodAdmin {
	return miservice.NewAuthMethodAdmin(miservice.AuthMethodAdminDeps{
		Identities:   mistore.NewIdentityPostgres(pgtx.PoolConn(w.Infra.DB)),
		OrgRoles:     identityOrgRoles{db: w.Infra.DB},
		Permissions:  identityPermissions{db: w.Infra.DB, permission: w.Services.Platform.Permission},
		Admins:       instanceAdminIdentities{db: w.Infra.DB},
		Plans:        identityPlans{w},
		Events:       unsubscribedEvents{},
		AccessTokens: tokens,
		Tx:           pgtx.NewRunner(w.Infra.DB, machineIdentityStores),
	})
}

func newTokenAuthHandler(w *Wiring, admin *miservice.AuthMethodAdmin, tokens *miservice.AccessTokens, login *miservice.Login) *mihandler.TokenAuthHandler {
	pool := pgtx.PoolConn(w.Infra.DB)
	tokenAuth := miservice.NewTokenAuth(miservice.TokenAuthDeps{
		Admin: admin, TokenAuths: mistore.NewTokenAuthPostgres(pool), Tokens: mistore.NewAccessTokenPostgres(pool),
		AccessTokens: tokens, Login: login, Limits: identityPlans{w},
		MaxTokenAgeSeconds: int64(w.Infra.Config.MaxMachineIdentityTokenAgeSeconds),
	})
	return mihandler.NewTokenAuthHandler(tokenAuth, w.Services.Platform.AuditLog, identityTelemetry{w})
}

func machineIdentityStores(c pgtx.Conn) miservice.Stores {
	return miservice.Stores{
		Identities: mistore.NewIdentityPostgres(c), AccessTokens: mistore.NewAccessTokenPostgres(c), Revocations: mistore.NewRevocationPostgres(c),
		TokenAuths: mistore.NewTokenAuthPostgres(c), UniversalAuths: mistore.NewUniversalAuthPostgres(c),
		ClientSecrets: mistore.NewClientSecretPostgres(c),
	}
}

// TODO(port): access-control — replace with its membership service.
type identityOrgRoles struct{ db pg.DB }

func (r identityOrgRoles) HoldsOrgRole(ctx context.Context, identityID, orgID string) (bool, error) {
	var holds bool
	err := r.db.Primary().QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM memberships m JOIN membership_roles mr ON mr."membershipId" = m.id
			WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId::uuid AND m."actorIdentityId" = @identityId::uuid)`,
		pgx.NamedArgs{"identityId": identityID, "orgId": orgID}).Scan(&holds)
	if err != nil {
		return false, errutil.DatabaseErr("Find identity org membership").WithErr(err)
	}
	return holds, nil
}

// identityPermissions checks the identity subject at the organization or at the managing project.
// TODO(port): org-management, access-control — replace with the org permission service and its
// privilege-boundary check.
type identityPermissions struct {
	db         pg.DB
	permission *permission.Service
}

func denied(action miservice.IdentityAction) error {
	refusal := errutil.PermissionDenied(string(action), identitySubject, []any{})
	return auditlog.Denied(refusal, auditlog.Denial{Action: string(action), Subject: identitySubject})
}

func (p identityPermissions) AssertAccess(ctx context.Context, actor *auth.Identity, identity *mimodels.Identity, action miservice.IdentityAction) error {
	_, err := p.assert(ctx, actor, identity, action)
	return err
}

// assert reports whether the actor holds the built-in org admin role, which out-ranks every org grant.
func (p identityPermissions) assert(ctx context.Context, actor *auth.Identity, identity *mimodels.Identity, action miservice.IdentityAction) (isOrgAdmin bool, err error) {
	if projectID := identity.ProjectID(); projectID != nil {
		result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
			Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: *projectID, ActorAuthMethod: actor.AuthMethod,
			ActorOrgID: actor.OrgID, ActionProjectType: permission.ActionProjectTypeAny,
		})
		if err != nil {
			return false, err
		}
		if !result.Permission.Rules.Can(string(action), identitySubject, map[string]any{"identityId": identity.ID()}) {
			return false, denied(action)
		}
		return false, nil
	}
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return false, errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	roles, _, err := p.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, actor.OrgID)
	if err != nil {
		return false, err
	}
	if len(roles) == 0 {
		return false, errutil.Forbidden(
			"You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
			actor.OrgID, actor.Actor)
	}
	if !orgRolesCanOnIdentity(roles, string(action)) {
		return false, denied(action)
	}
	for _, role := range roles {
		if role.Role == "admin" {
			return true, nil
		}
	}
	return false, nil
}

// orgRolesCanOnIdentity differs from orgRolesCan in what the built-in member role holds on identities.
func orgRolesCanOnIdentity(roles []orgRole, action string) bool {
	custom := make([]orgRole, 0, len(roles))
	allowed := false
	for _, role := range roles {
		switch role.Role {
		case "admin":
			allowed = true
		case "member":
			if action == "read" || action == "create" || action == "edit" || action == "delete" {
				allowed = true
			}
		default:
			custom = append(custom, role)
		}
	}
	return allowed || orgRolesCan(custom, action, identitySubject)
}

func (p identityPermissions) AssertAuthAccess(ctx context.Context, actor *auth.Identity, identity *mimodels.Identity, action miservice.IdentityAction, message string) error {
	isOrgAdmin, err := p.assert(ctx, actor, identity, action)
	if err != nil {
		return err
	}
	var newPrivilegeSystem bool
	err = p.db.Replica().QueryRow(ctx, `SELECT "shouldUseNewPrivilegeSystem" FROM organizations WHERE id = @id`,
		pgx.NamedArgs{"id": actor.OrgID}).Scan(&newPrivilegeSystem)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return errutil.DatabaseErr("Find organization privilege system").WithErr(err)
	}
	if newPrivilegeSystem || (isOrgAdmin && identity.ProjectID() == nil) {
		return nil
	}
	check := casl.BoundsCheck{Actions: []string{string(action)}, Subject: identitySubject, Message: message}
	if projectID := identity.ProjectID(); projectID != nil {
		return p.assertProjectAuthBounds(ctx, actor, identity, *projectID, check)
	}
	grants, _, err := p.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, actor.OrgID)
	if err != nil {
		return err
	}
	actorPermission, err := actorOrgPermission(actor, grants)
	if err != nil {
		return err
	}
	targets, err := identityOrgGrantPermissions(ctx, p.permission, actor.OrgID, identity.ID(), identity.Name())
	if err != nil {
		return err
	}
	return actorPermission.AssertOutranks(check, targets)
}

// assertProjectAuthBounds compares the actor's project permission with what the identity's project roles grant.
// TODO(port): access-control — include the folder grants of both (getProjectPermissionWithFolderGrants).
func (p identityPermissions) assertProjectAuthBounds(ctx context.Context, actor *auth.Identity, identity *mimodels.Identity, projectID string, check casl.BoundsCheck) error {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID, ActorAuthMethod: actor.AuthMethod,
		ActorOrgID: actor.OrgID, ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return err
	}
	var held []casl.RolePermission
	if identityUUID, parseErr := uuid.Parse(identity.ID()); parseErr == nil {
		if held, err = p.permission.HeldProjectRolePermissions(ctx, auth.ActorTypeIdentity, identityUUID, actor.OrgID, projectID); err != nil {
			return err
		}
	}
	check.Fields = map[string]any{"identityId": identity.ID()}
	return casl.NewActorPermission(result.Permission.Rules, false).AssertOutranks(check, held)
}

// TODO(port): instance-config-core — replace with its IsInstanceAdminIdentity.
type instanceAdminIdentities struct{ db pg.DB }

func (a instanceAdminIdentities) IsInstanceAdminIdentity(ctx context.Context, identityID string) (bool, error) {
	var isAdmin bool
	err := a.db.Replica().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM super_admin WHERE @id = ANY("adminIdentityIds"))`,
		pgx.NamedArgs{"id": identityID}).Scan(&isAdmin)
	if err != nil {
		return false, errutil.DatabaseErr("Find instance admin identities").WithErr(err)
	}
	return isAdmin, nil
}

type identityPlans struct{ w *Wiring }

func (p identityPlans) license() *licenseservice.Service {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName)
}

func (p identityPlans) IPAllowlistingAllowed(ctx context.Context, orgID string) (bool, error) {
	return p.license().GetPlan(ctx, orgID).Has(licensemodels.FeatureIpAllowlisting), nil
}

func (p identityPlans) ResourceLimits(ctx context.Context, orgID string) licensemodels.ResourceLimits {
	return p.license().GetResourceLimits(ctx, orgID)
}

// unsubscribedEvents drops events: no consumer of identity.authentication events is wired yet, and
// the outbox writes nothing for an event without subscribers.
// TODO(port): events — emit through its service once it is wired.
type unsubscribedEvents struct{}

func (unsubscribedEvents) EmitIn(context.Context, *pgtx.Tx, []eventmodels.Input) error { return nil }

type identityTelemetry struct{ w *Wiring }

func (t identityTelemetry) Record(ctx context.Context, event, organizationID string, properties map[string]any) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return
	}
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.Event(event), DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: organizationID, OrganizationName: actor.OrgName, Properties: properties,
	})
}

// orgIdentityAccess answers the org-level identity checks of the identity routes.
// TODO(port): organizations — replace with its org permission service and held-role boundary.
type orgIdentityAccess struct{ permissions identityPermissions }

func (a orgIdentityAccess) orgRoles(ctx context.Context, actor *auth.Identity) ([]orgRole, error) {
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return nil, errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	roles, _, err := a.permissions.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if len(roles) == 0 {
		return nil, errutil.Forbidden(
			"You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
			actor.OrgID, actor.Actor)
	}
	return roles, nil
}

func (a orgIdentityAccess) AssertOrgAccess(ctx context.Context, actor *auth.Identity, action miservice.IdentityAction) error {
	roles, err := a.orgRoles(ctx, actor)
	if err != nil {
		return err
	}
	if !orgRolesCanOnIdentity(roles, string(action)) {
		return denied(action)
	}
	return nil
}

func (a orgIdentityAccess) usesNewPrivilegeSystem(ctx context.Context, orgID uuid.UUID) (bool, error) {
	var newPrivilegeSystem bool
	err := a.permissions.db.Replica().QueryRow(ctx, `SELECT "shouldUseNewPrivilegeSystem" FROM organizations WHERE id = @id`,
		pgx.NamedArgs{"id": orgID}).Scan(&newPrivilegeSystem)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return false, errutil.DatabaseErr("Find organization privilege system").WithErr(err)
	}
	return newPrivilegeSystem, nil
}

// AssertOutranks passes an org admin; the new privilege system only asks for the action itself, the legacy one
// for every permission the identity's org roles grant.
func (a orgIdentityAccess) AssertOutranks(ctx context.Context, actor *auth.Identity, identityID string, action miservice.IdentityAction, message string) error {
	roles, err := a.orgRoles(ctx, actor)
	if err != nil {
		return err
	}
	for _, role := range roles {
		if role.Role == "admin" {
			return nil
		}
	}
	newPrivilegeSystem, err := a.usesNewPrivilegeSystem(ctx, actor.OrgID)
	if err != nil {
		return err
	}
	if !newPrivilegeSystem {
		actorPermission, err := actorOrgPermission(actor, roles)
		if err != nil {
			return err
		}
		held, err := identityOrgGrantPermissions(ctx, a.permissions.permission, actor.OrgID, identityID, "")
		if err != nil {
			return err
		}
		return actorPermission.AssertOutranks(casl.BoundsCheck{Actions: []string{string(action)}, Subject: identitySubject, Message: message}, held)
	}
	if orgRolesCanOnIdentity(roles, string(action)) {
		return nil
	}
	return errutil.Forbidden("%s", casl.BoundsMessage(message, true, string(action), identitySubject)).
		WithName(casl.PermissionBoundaryErrorName).
		WithDetails(map[string]any{"missingPermissions": []casl.MissingPermission{{Action: string(action), Subject: identitySubject}}})
}

// TODO(port): organizations, access-control — replace with their membership and root org reads.
type identityRootOrgs struct{ db pg.DB }

func (o identityRootOrgs) FindIdentityRootOrg(ctx context.Context, identityID string) (*miservice.RootOrg, error) {
	var org miservice.RootOrg
	err := o.db.Replica().QueryRow(ctx, `
		SELECT o.id::text, o.name, o.slug FROM memberships m JOIN organizations o ON o.id = m."scopeOrgId"
		WHERE m.scope = 'organization' AND m."actorIdentityId" = @identityId::uuid AND o."rootOrgId" IS NULL
		  AND EXISTS (SELECT 1 FROM membership_roles mr WHERE mr."membershipId" = m.id)
		ORDER BY m."createdAt" LIMIT 1`, pgx.NamedArgs{"identityId": identityID}).Scan(&org.ID, &org.Name, &org.Slug)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Find identity root organization").WithErr(err)
	}
	return &org, nil
}
