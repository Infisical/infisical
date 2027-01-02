package server

import (
	"context"
	"errors"
	"github.com/infisical/api/internal/platform/permission"
	"slices"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accesscontrolmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	miservice "github.com/infisical/api/internal/domain/platform/machineidentity/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var builtInOrgRoles = []string{"admin", "member", "no-access"}

// identityRoleGrants answers the role questions of identity create and update.
// TODO(port): organizations — replace with its org permission service (getOrgPermissionByRoles, assertBounds).
type identityRoleGrants struct {
	w      *Wiring
	access orgIdentityAccess
}

func (g identityRoleGrants) ResolveOrgRole(ctx context.Context, orgID, slug string) (*string, error) {
	if slices.Contains(builtInOrgRoles, slug) {
		return nil, nil //nolint:nilnil // a built-in role has no row
	}
	owner, err := uuid.Parse(orgID)
	if err != nil {
		return nil, errutil.BadRequest("Invalid organization ID")
	}
	roles := Resolve[*accesscontrolservice.Roles](g.w, RolesServiceName)
	resolved, err := roles.Resolve(ctx, accesscontrolmodels.OrgRoles(owner), []string{slug}, builtInOrgRoles, false)
	if err != nil {
		return nil, err
	}
	id := resolved[0].Role.ID().String()
	return &id, nil
}

func (g identityRoleGrants) CustomRolesAllowed(ctx context.Context, orgID string) bool {
	return Resolve[*licenseservice.Service](g.w, licenseServiceName).GetPlan(ctx, orgID).Has(licensemodels.FeatureRbac)
}

// AssertCanGrant passes an org admin. On the new privilege system the actor needs grant-privileges on
// identities; on the legacy one every permission the role grants.
func (g identityRoleGrants) AssertCanGrant(ctx context.Context, actor *auth.Identity, role, message string) error {
	roles, err := g.access.orgRoles(ctx, actor)
	if err != nil {
		return err
	}
	for _, role := range roles {
		if role.Role == "admin" {
			return nil
		}
	}
	newPrivilegeSystem, err := g.access.usesNewPrivilegeSystem(ctx, actor.OrgID)
	if err != nil {
		return err
	}
	const action = "grant-privileges"
	if !newPrivilegeSystem {
		actorPermission, err := actorOrgPermission(actor, roles)
		if err != nil {
			return err
		}
		granted, err := orgRolePermission(ctx, Resolve[*accesscontrolservice.Roles](g.w, RolesServiceName), actor.OrgID, role)
		if err != nil {
			return err
		}
		return actorPermission.AssertCanGrant(casl.BoundsCheck{Actions: []string{action}, Subject: identitySubject, Message: message}, []casl.RolePermission{granted})
	}
	if orgRolesCan(customOrgRoles(roles), action, identitySubject) {
		return nil
	}
	return errutil.Forbidden("%s", casl.BoundsMessage(message, true, action, identitySubject)).
		WithName(casl.PermissionBoundaryErrorName).
		WithDetails(map[string]any{"missingPermissions": []casl.MissingPermission{{Action: action, Subject: identitySubject}}})
}

func customOrgRoles(roles []orgRole) []orgRole {
	custom := make([]orgRole, 0, len(roles))
	for _, role := range roles {
		if !slices.Contains(builtInOrgRoles, role.Role) {
			custom = append(custom, role)
		}
	}
	return custom
}

const identityLimitReachedMessage = "Failed to create identity due to identity limit reached. Upgrade plan to create more identities."

// identitySeats applies the plan's identity limit.
type identitySeats struct{ w *Wiring }

func (s identitySeats) license() *licenseservice.Service {
	return Resolve[*licenseservice.Service](s.w, licenseServiceName)
}

func (s identitySeats) AssertRoom(ctx context.Context, orgID string) error {
	plan := s.license().GetPlan(ctx, orgID)
	if !plan.IsLimited(licensemodels.LimitIdentities) {
		return nil
	}
	usage, err := s.license().GetSeatUsage(ctx, orgID)
	if err != nil {
		return err
	}
	if plan.Exceeds(licensemodels.LimitIdentities, usage.IdentitiesUsed, 0) {
		return errutil.BadRequest(identityLimitReachedMessage)
	}
	return nil
}

// AssertRoomIn counts under the billable-actor lock so two concurrent creates cannot both pass a full plan.
// TODO(port): organizations — replace with its lockAndCountBillableOrgActors.
func (s identitySeats) AssertRoomIn(ctx context.Context, tx *pgtx.Tx, orgID string) error {
	plan := s.license().GetPlan(ctx, orgID)
	if !plan.IsLimited(licensemodels.LimitIdentities) {
		return nil
	}
	scope := s.license().SeatCountScope(orgID)
	lockKey := "org-billable-actor-count:instance"
	if scopedOrgID, ok := scope.OrgID(); ok {
		rootOrgID, err := licenseOrgDirectory{db: s.w.Infra.DB}.FindRootOrgID(ctx, scopedOrgID)
		if err != nil {
			return err
		}
		if rootOrgID == "" {
			return errutil.NotFound("Organization with ID '%s' not found", orgID)
		}
		scope = licensemodels.OrgUsage(rootOrgID)
		lockKey = "org-billable-actor-count:" + rootOrgID
	}
	runner := pgtx.NewRunner(s.w.Infra.DB, func(c pgtx.Conn) pgtx.Conn { return c })
	var users, identities int
	err := runner.Within(tx).Run(ctx, func(ctx context.Context, c pgtx.Conn, _ *pgtx.Tx) error {
		if _, err := c.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended(@key, 0))`, pgx.NamedArgs{"key": lockKey}); err != nil {
			return errutil.DatabaseErr("Lock billable actor count").WithErr(err)
		}
		err := c.Writer().QueryRow(ctx, billableScopesSQL+`
			SELECT
				(SELECT count(*) FROM counted_members WHERE kind = 'u') + (SELECT count(*) FROM projectless_users),
				(SELECT count(*) FROM counted_members WHERE kind = 'i') + (SELECT count(*) FROM projectless_identities)`,
			billableScopeArgs(scope)).Scan(&users, &identities)
		if err != nil {
			return errutil.DatabaseErr("Count billable org actors").WithErr(err)
		}
		return nil
	})
	if err != nil {
		return err
	}
	usage := licensemodels.SeatUsageFromBillableActors(users, identities)
	if plan.Exceeds(licensemodels.LimitIdentities, usage.IdentitiesUsed, 0) {
		return errutil.BadRequest(identityLimitReachedMessage)
	}
	return nil
}

func (s identitySeats) Sync(ctx context.Context, orgID string) {
	metering := Resolve[*licenseservice.Metering](s.w, licenseMeteringName)
	metering.SyncSeats(ctx, orgID)
	metering.Emit(ctx, orgID, licensemodels.MeterIdentities)
}

// identityMembershipWriter writes an identity's org membership and metadata.
// TODO(port): access-control — replace with its membership service (addMembers, replaceAttributes).
type identityMembershipWriter struct{ tx pgtx.Runner[pgtx.Conn] }

func newIdentityMembershipWriter(db pg.DB) identityMembershipWriter {
	return identityMembershipWriter{tx: pgtx.NewRunner(db, func(c pgtx.Conn) pgtx.Conn { return c })}
}

func (m identityMembershipWriter) AddOrgMemberIn(ctx context.Context, tx *pgtx.Tx, orgID, identityID, role string, customRoleID *string) error {
	return m.tx.Within(tx).Run(ctx, func(ctx context.Context, c pgtx.Conn, _ *pgtx.Tx) error {
		storedRole := role
		if customRoleID != nil {
			storedRole = "custom"
		}
		_, err := c.Writer().Exec(ctx, `
			WITH membership AS (
				INSERT INTO memberships (scope, "actorIdentityId", "scopeOrgId", "isActive")
				VALUES ('organization', @identityId::uuid, @orgId::uuid, true) RETURNING id
			)
			INSERT INTO membership_roles (role, "customRoleId", "membershipId")
			SELECT @role, @customRoleId::uuid, id FROM membership`,
			pgx.NamedArgs{"identityId": identityID, "orgId": orgID, "role": storedRole, "customRoleId": customRoleID})
		if err != nil {
			return errutil.DatabaseErr("Add identity org membership").WithErr(err)
		}
		return nil
	})
}

func (m identityMembershipWriter) ReplaceMetadataIn(ctx context.Context, tx *pgtx.Tx, orgID, identityID string, metadata []miservice.MetadataEntry) ([]miservice.IdentityMetadata, error) {
	stored := make([]miservice.IdentityMetadata, 0, len(metadata))
	err := m.tx.Within(tx).Run(ctx, func(ctx context.Context, c pgtx.Conn, _ *pgtx.Tx) error {
		args := pgx.NamedArgs{"identityId": identityID, "orgId": orgID}
		if _, err := c.Writer().Exec(ctx, `DELETE FROM identity_metadata WHERE "identityId" = @identityId::uuid AND "orgId" = @orgId::uuid`, args); err != nil {
			return errutil.DatabaseErr("Delete identity metadata").WithErr(err)
		}
		for _, entry := range metadata {
			row := miservice.IdentityMetadata{Key: entry.Key, Value: entry.Value}
			err := c.Writer().QueryRow(ctx, `
				INSERT INTO identity_metadata (key, value, "orgId", "identityId")
				VALUES (@key, @value, @orgId::uuid, @identityId::uuid) RETURNING id::text`,
				pgx.NamedArgs{"identityId": identityID, "orgId": orgID, "key": entry.Key, "value": entry.Value}).Scan(&row.ID)
			if err != nil {
				return errutil.DatabaseErr("Insert identity metadata").WithErr(err)
			}
			stored = append(stored, row)
		}
		return nil
	})
	return stored, err
}

// AssertCanManageIdentityOf passes an identity the actor's org owns. One linked into a sub-org from its root
// org needs the actor's root org permission to link identities.
// TODO(port): organizations — replace with its orgIdentityMembershipService.assertCanManageIdentity.
func (g identityRoleGrants) AssertCanManageIdentityOf(ctx context.Context, actor *auth.Identity, identityOrgID string) error {
	if identityOrgID == actor.OrgID.String() {
		return nil
	}
	var rootOrgID *string
	err := g.access.permissions.db.Replica().QueryRow(ctx, `SELECT "rootOrgId"::text FROM organizations WHERE id = @id`,
		pgx.NamedArgs{"id": actor.OrgID}).Scan(&rootOrgID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return errutil.DatabaseErr("Find organization").WithErr(err)
	}
	if rootOrgID == nil || *rootOrgID == actor.OrgID.String() {
		return nil
	}
	rootID, err := uuid.Parse(*rootOrgID)
	if err != nil {
		return errutil.InternalServer("Invalid root organization ID").WithErr(err)
	}
	grants, _, err := g.access.permissions.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, rootID)
	if err != nil {
		return err
	}
	if len(grants) == 0 {
		return errutil.Forbidden(
			"You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
			rootID, actor.Actor)
	}
	rootPermission, err := actorOrgPermission(actor, grants)
	if err != nil {
		return err
	}
	if rootPermission.Can(linkIdentityAction, subOrganizationSubject, nil) {
		return nil
	}
	refusal := errutil.PermissionDenied(linkIdentityAction, subOrganizationSubject, []any{})
	return auditlog.Denied(refusal, auditlog.Denial{Action: linkIdentityAction, Subject: subOrganizationSubject})
}

const (
	linkIdentityAction     = "link-identity"
	subOrganizationSubject = "sub-organization"
)

func (s identitySeats) SyncAll(ctx context.Context, orgID string) {
	metering := Resolve[*licenseservice.Metering](s.w, licenseMeteringName)
	metering.SyncSeats(ctx, orgID)
	metering.EmitAll(ctx, orgID)
}

func (m identityMembershipWriter) ChangeOrgRoleIn(ctx context.Context, tx *pgtx.Tx, orgID, identityID, role string, customRoleID *string) error {
	return m.tx.Within(tx).Run(ctx, func(ctx context.Context, c pgtx.Conn, _ *pgtx.Tx) error {
		storedRole := role
		if customRoleID != nil {
			storedRole = "custom"
		}
		_, err := c.Writer().Exec(ctx, `
			WITH membership AS (
				SELECT id FROM memberships
				WHERE scope = 'organization' AND "actorIdentityId" = @identityId::uuid AND "scopeOrgId" = @orgId::uuid
			), removed AS (
				DELETE FROM membership_roles WHERE "membershipId" IN (SELECT id FROM membership)
			)
			INSERT INTO membership_roles (role, "customRoleId", "membershipId")
			SELECT @role, @customRoleId::uuid, id FROM membership`,
			pgx.NamedArgs{"identityId": identityID, "orgId": orgID, "role": storedRole, "customRoleId": customRoleID})
		if err != nil {
			return errutil.DatabaseErr("Change identity org role").WithErr(err)
		}
		return nil
	})
}

// identityAlerts deletes the alerts on a deleted identity's authentication events.
// TODO(port): alerting — replace with its lifecycle service (deleteAlertsForDeletedResource).
type identityAlerts struct{ writer identityMembershipWriter }

func (a identityAlerts) DeleteForIdentityIn(ctx context.Context, tx *pgtx.Tx, identityID string) error {
	return a.writer.tx.Within(tx).Run(ctx, func(ctx context.Context, c pgtx.Conn, _ *pgtx.Tx) error {
		_, err := c.Writer().Exec(ctx, `DELETE FROM alerts WHERE "resourceType" = 'identity.authentication' AND "resourceId" = @identityId`,
			pgx.NamedArgs{"identityId": identityID})
		if err != nil {
			return errutil.DatabaseErr("Delete identity alerts").WithErr(err)
		}
		return nil
	})
}

// identityMetadata reads identity_metadata. TODO(port): resource metadata.
type identityMetadata struct{ db pg.DB }

func (m identityMetadata) ListMetadata(ctx context.Context, identityIDs []string) (map[string][]miservice.IdentityMetadata, error) {
	byIdentity := make(map[string][]miservice.IdentityMetadata, len(identityIDs))
	for _, id := range identityIDs {
		byIdentity[id] = []miservice.IdentityMetadata{}
	}
	if len(identityIDs) == 0 {
		return byIdentity, nil
	}
	rows, err := m.db.Replica().Query(ctx,
		`SELECT "identityId"::text, id::text, key, value FROM identity_metadata WHERE "identityId" = ANY(@ids::uuid[])`,
		pgx.NamedArgs{"ids": identityIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("List identity metadata").WithErr(err)
	}
	defer rows.Close()
	for rows.Next() {
		var identityID string
		var entry miservice.IdentityMetadata
		if err := rows.Scan(&identityID, &entry.ID, &entry.Key, &entry.Value); err != nil {
			return nil, errutil.DatabaseErr("List identity metadata").WithErr(err)
		}
		byIdentity[identityID] = append(byIdentity[identityID], entry)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("List identity metadata").WithErr(err)
	}
	return byIdentity, nil
}

// projectIdentityAccess answers the project-level identity checks of the project identity routes.
// TODO(port): access-control — use its project permission with folder grants and held-role permissions.
type projectIdentityAccess struct {
	permission *permission.Service
	org        orgIdentityAccess
}

func (a projectIdentityAccess) Permission(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error) {
	result, err := a.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return nil, err
	}
	return result.Permission.Rules, nil
}

// AssertOutranks compares the actor with what the identity's project roles grant now; the new privilege
// system only asks for the action itself.
func (a projectIdentityAccess) AssertOutranks(ctx context.Context, actor *auth.Identity, projectID, identityID string, action miservice.IdentityAction, message string) error {
	rules, err := a.Permission(ctx, actor, projectID)
	if err != nil {
		return err
	}
	newPrivilegeSystem, err := a.org.usesNewPrivilegeSystem(ctx, actor.OrgID)
	if err != nil {
		return err
	}
	var held []casl.RolePermission
	if identityUUID, parseErr := uuid.Parse(identityID); parseErr == nil {
		held, err = a.permission.HeldProjectRolePermissions(ctx, auth.ActorTypeIdentity, identityUUID, actor.OrgID, projectID)
		if err != nil {
			return err
		}
	}
	return casl.NewActorPermission(rules, newPrivilegeSystem).AssertOutranks(casl.BoundsCheck{
		Actions: []string{string(action)}, Subject: identitySubject, Fields: map[string]any{"identityId": identityID}, Message: message,
	}, held)
}
