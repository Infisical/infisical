package server

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accessmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	notificationmodels "github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	notificationservice "github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	kmssvc "github.com/infisical/api/internal/domain/platform/kmscore/service"
	kmsstore "github.com/infisical/api/internal/domain/platform/kmscore/store"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	pmhandler "github.com/infisical/api/internal/domain/platform/projectmanagement/handler"
	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	projectsservice "github.com/infisical/api/internal/domain/platform/projects/service"
	projectsstore "github.com/infisical/api/internal/domain/platform/projects/store"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ProvidedProjects is the name other domains Resolve the Projects Core service under.
const ProvidedProjects = "platform/projects"

// ProvidedProjectManagement is the name other domains Resolve the project management service under.
const ProvidedProjectManagement = "platform/projectmanagement"

func init() {
	var handler *pmhandler.Handler
	RegisterDomain(Domain{
		Name: "platform/projects",
		Build: func(ctx context.Context, w *Wiring) error {
			projects := projectsservice.New(ctx, w.Logger, &projectsservice.Deps{
				Store: projectsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) projectsservice.Stores {
					return projectsservice.Stores{Projects: projectsstore.NewPostgres(c)}
				}),
			})
			Provide(w, ProvidedProjects, projects)

			management := pmservice.New(ctx, w.Logger, &pmservice.Deps{
				OrgAdmin: &pmservice.OrgAdminDeps{
					Projects: projects, Permission: projectOrgAdminPermission{w},
					Memberships: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) pmservice.AdminMemberships {
						return projectAdminStores{conn, accessstore.NewLocksPostgres(conn), accessstore.NewMembershipsPostgres(conn)}
					}),
				},
				Projects:           projects,
				OrgPermission:      projectOrgPermission{orgAuditLogRules{w.Services.Platform.Permission}},
				ProjectAccess:      projectAccess{w.Services.Platform.Permission},
				Memberships:        projectMemberships{w.Infra.DB},
				Environments:       projectEnvironments{w.Infra.DB},
				ProjectUsers:       projectUsers{w.Infra.DB},
				BlindIndex:         projectBlindIndex{},
				ServiceTokens:      projectServiceTokens{w.Infra.DB},
				Integrations:       projectIntegrations{w.Infra.DB},
				FolderTree:         projectFolderTree{w.Infra.DB},
				ListingRoles:       projectListingRoles{w},
				ProjectPermissions: projectPermissionView{w},
				IdentityMembers:    newProjectIdentityMemberDeps(w),
				AssumedActors:      projectPermissionView{w},
				Encryption: pmservice.EncryptionDeps{
					Keys: projectEncryption{w}, Backups: projectEncryption{w}, Plan: projectWritePlan{w},
				},
				RoleRoutes: &pmservice.RoleRouteDeps{
					ResolveRoles: func() pmservice.CustomRoleAccess { return Resolve[*accessservice.Roles](w, RolesServiceName) },
					Projects:     projectRoleProjects{projects, pgtx.PoolConn(w.Infra.DB)}, Plan: projectWritePlan{w},
				},
				Writes: &pmservice.WriteDeps{
					Updates: projects, Deletion: projects, Projects: projects,
					Permission: projectWritePermission{w}, Plan: projectWritePlan{w},
					Division:  projectWriteQueries{pgtx.PoolConn(w.Infra.DB)},
					Roles:     projectWriteQueries{pgtx.PoolConn(w.Infra.DB)},
					Lock:      projectWriteLock{w.Infra.KeyStore},
					Lifecycle: projectLifecycle{w},
					Telemetry: projectTelemetry{w},
					KMS: projectCreationKMS{
						tx: pgtx.NewRunner(w.Infra.DB, kmsstore.NewPostgresKeys),
					},
					IsCloud: w.Infra.Config.IsCloud, InfraManagementEnabled: w.Infra.Config.InternalInfraManagementEnabled,
					Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) pmservice.Creation { return projectWriteQueries{c} }),
				},
			})
			Provide(w, ProvidedProjectManagement, management)
			handler = pmhandler.New(management, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/projects", func(r *route.Router) {
				handler.Register(r)
				handler.RegisterEncryption(r)
				handler.RegisterIdentityMembers(r)
				handler.RegisterLegacyIdentityMembers(r, false)
				handler.RegisterProjectRoles(r, projectTelemetry{w})
			})
			w.Router.Route("/api/v1/workspace", func(r *route.Router) {
				handler.RegisterWorkspaceRolesV1(r, projectTelemetry{w})
				handler.RegisterDeprecatedV1(r)
			})
			w.Router.Route("/api/v2/workspace", func(r *route.Router) {
				handler.RegisterWorkspaceRolesV2(r, projectTelemetry{w})
				handler.RegisterLegacyIdentityMembers(r, true)
				handler.RegisterDeprecatedV2(r)
			})
			w.Router.Route("/api/v1/organization-admin", func(r *route.Router) {
				handler.RegisterOrgAdmin(r, projectAdminNotifier{w})
			})
		},
	})
}

type projectListingRoles struct{ w *Wiring }

func newProjectIdentityMemberDeps(w *Wiring) *pmservice.IdentityMemberDeps {
	conn := pgtx.PoolConn(w.Infra.DB)
	a := projectIdentityDirectory{w}
	runner := pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) pmservice.IdentityMemberTx {
		return projectIdentityMemberStores{conn: c, memberships: accessstore.NewMembershipsPostgres(c), locks: accessstore.NewLocksPostgres(c)}
	})
	return &pmservice.IdentityMemberDeps{
		Directory: a, Policy: a, Plan: projectWritePlan{w}, Roles: projectIdentityRoles{w},
		Members: projectIdentityMemberStores{conn: conn, memberships: accessstore.NewMembershipsPostgres(conn)},
		Write: func(ctx context.Context, work func(context.Context, pmservice.IdentityMemberTx) error) error {
			return runner.Run(ctx, func(ctx context.Context, st pmservice.IdentityMemberTx, _ *pgtx.Tx) error { return work(ctx, st) })
		},
		Changed: a.changed,
	}
}

type projectIdentityRoles struct{ w *Wiring }

func (p projectIdentityRoles) FindBySlug(ctx context.Context, owner accessmodels.RoleOwner, slug string) (*accessmodels.Role, error) {
	return Resolve[*accessservice.Roles](p.w, RolesServiceName).FindBySlug(ctx, owner, slug)
}

type projectIdentityMemberStores struct {
	conn        pgtx.Conn
	memberships accessstore.Memberships
	locks       accessstore.Locks
}

func (p projectIdentityMemberStores) List(ctx context.Context, scope accessmodels.Scope) ([]*accessmodels.Membership, error) {
	return p.memberships.ListByScope(ctx, scope, accessmodels.ActorIdentity, pgtx.Replica)
}

func (p projectIdentityMemberStores) Find(ctx context.Context, scope accessmodels.Scope, id uuid.UUID) (*accessmodels.Membership, error) {
	return p.find(ctx, scope, id, pgtx.Replica)
}

func (p projectIdentityMemberStores) find(ctx context.Context, scope accessmodels.Scope, id uuid.UUID, from pgtx.ReadFrom) (*accessmodels.Membership, error) {
	rows, err := p.memberships.FindByActors(ctx, scope, []accessmodels.Actor{{Kind: accessmodels.ActorIdentity, ID: id}}, from)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return rows[0], nil
}

func (p projectIdentityMemberStores) ByID(ctx context.Context, id uuid.UUID) (*accessmodels.Membership, error) {
	return p.memberships.FindByID(ctx, id, pgtx.Replica)
}

func (p projectIdentityMemberStores) Add(ctx context.Context, row *accessmodels.Membership, root uuid.UUID) error {
	id := row.Actor().ID
	if err := p.locks.OrgAccess(ctx, root, []uuid.UUID{id}); err != nil {
		return err
	}
	existing, err := p.find(ctx, row.Scope(), id, pgtx.Primary)
	if err != nil {
		return err
	}
	if existing != nil {
		return errutil.BadRequest("Identity is already a member")
	}
	active, err := projectIdentityOrgAccess(ctx, p.conn, row.OrgID(), id)
	if err != nil {
		return err
	}
	if !active {
		return errutil.BadRequest("'%s' is no longer an active member of this organization, so access was not granted.", id)
	}
	return p.memberships.Insert(ctx, row)
}

func (p projectIdentityMemberStores) lockMember(ctx context.Context, expected *accessmodels.Membership, retain string) (*accessmodels.Membership, error) {
	if retain != "" {
		if err := p.locks.LastAdmin(ctx, accessstore.LockScopeProject, expected.ProjectID()); err != nil {
			return nil, err
		}
	}
	ids, err := p.memberships.LockByIDs(ctx, []uuid.UUID{expected.ID()})
	if err != nil || len(ids) == 0 {
		return nil, err
	}
	row, err := p.memberships.FindByID(ctx, expected.ID(), pgtx.Primary)
	if err != nil || row == nil {
		return nil, err
	}
	if !row.UpdatedAt().Equal(expected.UpdatedAt()) {
		return nil, errutil.Conflict("Membership changed while this request was in flight. Retry the change.")
	}
	return row, nil
}

func (p projectIdentityMemberStores) assertRetainsAdmin(ctx context.Context, row, changed *accessmodels.Membership, retain string, now time.Time) error {
	if retain == "" {
		return nil
	}
	if changed != nil && changed.IsActive() {
		for _, role := range changed.Roles() {
			rec := role.Record()
			if rec.Role == "admin" && rec.CustomRoleID == nil &&
				(!rec.IsTemporary || (rec.TemporaryAccessEndTime != nil && rec.TemporaryAccessEndTime.After(now))) {
				return nil
			}
		}
	}
	count := accessstore.RoleHolderCount{Scope: row.Scope(), Role: "admin", Holders: accessstore.RoleHolderRule{CountsUnexpiredTemporary: true}, OnlyMembershipIDs: []uuid.UUID{row.ID()}}
	loses, err := p.memberships.CountLiveRoleHolders(ctx, count, now, pgtx.Primary)
	if err != nil || loses == 0 {
		return err
	}
	count.ExcludeMembershipIDs, count.OnlyMembershipIDs = count.OnlyMembershipIDs, nil
	remaining, err := p.memberships.CountLiveRoleHolders(ctx, count, now, pgtx.Primary)
	if err != nil {
		return err
	}
	if remaining == 0 {
		return errutil.BadRequest("%s", retain)
	}
	return nil
}

func (p projectIdentityMemberStores) Change(ctx context.Context, expected *accessmodels.Membership, roles []accessmodels.RoleInput, custom accessmodels.CustomRoleIDs, retain string) (*accessmodels.Membership, error) {
	row, err := p.lockMember(ctx, expected, retain)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, errutil.NotFound("Membership with ID '%s' not found", expected.ID())
	}
	now := time.Now()
	if err := row.ChangeRoles(roles, custom, now); err != nil {
		return nil, err
	}
	if err := p.assertRetainsAdmin(ctx, row, row, retain, now); err != nil {
		return nil, err
	}
	return p.memberships.Save(ctx, row)
}

func (p projectIdentityMemberStores) Remove(ctx context.Context, expected *accessmodels.Membership, retain string) (*accessmodels.Membership, error) {
	row, err := p.lockMember(ctx, expected, retain)
	if err != nil || row == nil {
		return nil, err
	}
	if err := p.assertRetainsAdmin(ctx, row, nil, retain, time.Now()); err != nil {
		return nil, err
	}
	if err := p.memberships.DeleteByIDs(ctx, []uuid.UUID{row.ID()}); err != nil {
		return nil, err
	}
	if err := p.cleanup(ctx, row); err != nil {
		return nil, err
	}
	return row, nil
}

// TODO(port): application memberships and alert lifecycle — use their transaction-bound cleanup services.
func (p projectIdentityMemberStores) cleanup(ctx context.Context, row *accessmodels.Membership) error {
	resource, err := p.memberships.FindDirectInProject(ctx, row.OrgID(), row.ProjectID(), row.Actor(), pgtx.Primary)
	if err != nil {
		return err
	}
	ids := make([]uuid.UUID, 0, len(resource))
	for _, m := range resource {
		if m.Scope().Kind == accessmodels.ScopeResource {
			ids = append(ids, m.ID())
		}
	}
	if len(ids) != 0 {
		if err := p.memberships.DeleteByIDs(ctx, ids); err != nil {
			return err
		}
	}
	if err := p.clearIdentityPersonalValues(ctx, row); err != nil {
		return err
	}
	return p.deleteIdentityAlerts(ctx, row)
}

// TODO(port): agent-vault — use the transaction-bound personal values cleanup.
func (p projectIdentityMemberStores) clearIdentityPersonalValues(ctx context.Context, row *accessmodels.Membership) error {
	w := p.conn.Writer()
	projectID, id := row.ProjectID(), row.Actor().ID
	var present bool
	err := w.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM agent_vault_personal_values v
 JOIN agent_vault_services s ON s.id=v."serviceId" WHERE s."projectId"=$1 AND v."identityId"=$2)`, projectID, id).Scan(&present)
	if err != nil {
		return errutil.DatabaseErr("Find agent vault personal values").WithErr(err)
	}
	if !present {
		return nil
	}
	if _, err := w.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, keystore.PgLockClearAgentVaultPersonalValues(projectID)); err != nil {
		return errutil.DatabaseErr("Lock agent vault personal values").WithErr(err)
	}
	_, err = w.Exec(ctx, `
WITH live_project_roles AS (
 SELECT m."actorIdentityId",m."actorGroupId",r.role FROM memberships m JOIN membership_roles r ON r."membershipId"=m.id
 WHERE m.scope='project' AND m."scopeProjectId"=$1 AND m."isActive"
   AND (NOT r."isTemporary" OR r."temporaryAccessEndTime">CURRENT_TIMESTAMP)
), held_groups AS (
 SELECT g."groupId" FROM identity_group_membership g
 JOIN live_project_roles r ON r."actorGroupId"=g."groupId" WHERE g."identityId"=$2
)
DELETE FROM agent_vault_personal_values v USING agent_vault_services s
WHERE v."serviceId"=s.id AND s."projectId"=$1 AND v."identityId"=$2
 AND NOT EXISTS (SELECT 1 FROM live_project_roles r WHERE r.role='admin'
   AND (r."actorIdentityId"=$2 OR r."actorGroupId" IN (SELECT "groupId" FROM held_groups)))
 AND NOT EXISTS (
   SELECT 1 FROM memberships m WHERE m.scope='resource' AND m."scopeProjectId"=$1
     AND (m."actorIdentityId"=$2 OR m."actorGroupId" IN (SELECT "groupId" FROM held_groups))
     AND ((m."scopeResourceType"='agent-vault-service' AND m."scopeResourceId"=s.id::text)
       OR (m."scopeResourceType"='agent-vault-access-bundle' AND EXISTS (
         SELECT 1 FROM agent_vault_access_bundle_services b
         WHERE b."accessBundleId"::text=m."scopeResourceId" AND b."serviceId"=s.id)))
 )`, projectID, id)
	if err != nil {
		return errutil.DatabaseErr("Delete agent vault personal values without a grant").WithErr(err)
	}
	return nil
}

func (p projectIdentityMemberStores) deleteIdentityAlerts(ctx context.Context, row *accessmodels.Membership) error {
	w := p.conn.Writer()
	rows, err := w.Query(ctx, `SELECT id FROM alerts WHERE "orgId"=$1 AND "projectId"=$2 AND "resourceType"='identity.authentication' AND "resourceId"=$3`, row.OrgID(), row.ProjectID(), row.Actor().ID.String())
	if err != nil {
		return errutil.DatabaseErr("List identity authentication alerts").WithErr(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return errutil.DatabaseErr("List identity authentication alerts").WithErr(err)
	}
	if len(ids) == 0 {
		return nil
	}
	_, err = w.Exec(ctx, `
UPDATE alert_slack_messages m
SET "alertId"=NULL,"alertChannelId"=NULL,"detachedEncryptedConfig"=c."encryptedConfig","detachedProjectId"=c."projectId"
FROM alert_channels c, alerts a, alert_channel_memberships cm
WHERE m."alertId"=ANY($1) AND a.id=m."alertId" AND c.id=m."alertChannelId"
 AND cm."alertId"=a.id AND cm."channelId"=c.id AND a.enabled AND c.enabled`, ids)
	if err != nil {
		return errutil.DatabaseErr("Detach alert slack messages from alerts").WithErr(err)
	}
	rows, err = w.Query(ctx, `SELECT DISTINCT "channelId" FROM alert_channel_memberships WHERE "alertId"=ANY($1)`, ids)
	if err != nil {
		return errutil.DatabaseErr("List identity authentication alert channels").WithErr(err)
	}
	channels, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return errutil.DatabaseErr("List identity authentication alert channels").WithErr(err)
	}
	if _, err = w.Exec(ctx, `DELETE FROM alerts WHERE id=ANY($1)`, ids); err != nil {
		return errutil.DatabaseErr("Delete identity authentication alerts").WithErr(err)
	}
	if len(channels) > 0 {
		if _, err = w.Exec(ctx, `DELETE FROM alert_channels WHERE id=ANY($1)`, channels); err != nil {
			return errutil.DatabaseErr("Delete identity authentication alert channels").WithErr(err)
		}
	}
	return nil
}

// TODO(port): machine-identities — replace directory reads and lockouts with the identity service.
type projectIdentityDirectory struct{ w *Wiring }

func (p projectIdentityDirectory) Facts(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]pmservice.IdentityFact, error) {
	out := make(map[uuid.UUID]pmservice.IdentityFact, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := pgtx.PoolConn(p.w.Infra.DB).Reader(pgtx.Replica).Query(ctx, `SELECT id,name,"orgId","projectId","isDisabled","hasDeleteProtection" FROM identities WHERE id=ANY($1)`, ids)
	if err != nil {
		return nil, errutil.DatabaseErr("ListIdentityFacts").WithErr(err)
	}
	defer rows.Close()
	for rows.Next() {
		var f pmservice.IdentityFact
		if err := rows.Scan(&f.ID, &f.Name, &f.OrgID, &f.ProjectID, &f.Disabled, &f.DeleteProtected); err != nil {
			return nil, errutil.DatabaseErr("ListIdentityFacts").WithErr(err)
		}
		out[f.ID] = f
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("ListIdentityFacts").WithErr(err)
	}
	return out, nil
}

func (p projectIdentityDirectory) Details(ctx context.Context, ids []uuid.UUID, lockouts, metadata bool) (map[uuid.UUID]pmservice.IdentityDetails, error) {
	out := make(map[uuid.UUID]pmservice.IdentityDetails, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	conn := pgtx.PoolConn(p.w.Infra.DB)
	q := conn.Reader(pgtx.Replica)
	rows, err := q.Query(ctx, `
SELECT i.id, array_remove(ARRAY[
  CASE WHEN EXISTS (SELECT 1 FROM identity_universal_auths a WHERE a."identityId"=i.id) THEN 'universal-auth' END,
  CASE WHEN EXISTS (SELECT 1 FROM identity_gcp_auths a WHERE a."identityId"=i.id) THEN 'gcp-auth' END,
  CASE WHEN EXISTS (SELECT 1 FROM identity_alicloud_auths a WHERE a."identityId"=i.id) THEN 'alicloud-auth' END,
  CASE WHEN EXISTS (SELECT 1 FROM identity_aws_auths a WHERE a."identityId"=i.id) THEN 'aws-auth' END,
  CASE WHEN EXISTS (SELECT 1 FROM identity_kubernetes_auths a WHERE a."identityId"=i.id) THEN 'kubernetes-auth' END,
  CASE WHEN EXISTS (SELECT 1 FROM identity_oci_auths a WHERE a."identityId"=i.id) THEN 'oci-auth' END,
  CASE WHEN EXISTS (SELECT 1 FROM identity_oidc_auths a WHERE a."identityId"=i.id) THEN 'oidc-auth' END,
  CASE WHEN EXISTS (SELECT 1 FROM identity_azure_auths a WHERE a."identityId"=i.id) THEN 'azure-auth' END,
  CASE WHEN EXISTS (SELECT 1 FROM identity_token_auths a WHERE a."identityId"=i.id) THEN 'token-auth' END,
  CASE WHEN EXISTS (SELECT 1 FROM identity_jwt_auths a WHERE a."identityId"=i.id) THEN 'jwt-auth' END,
  CASE WHEN EXISTS (SELECT 1 FROM identity_ldap_auths a WHERE a."identityId"=i.id) THEN 'ldap-auth' END,
  CASE WHEN EXISTS (SELECT 1 FROM identity_tls_cert_auths a WHERE a."identityId"=i.id) THEN 'tls-cert-auth' END,
  CASE WHEN EXISTS (SELECT 1 FROM identity_spiffe_auths a WHERE a."identityId"=i.id) THEN 'spiffe-auth' END
], NULL) FROM identities i WHERE i.id=ANY($1)`, ids)
	if err != nil {
		return nil, errutil.DatabaseErr("ListAuthMethods").WithErr(err)
	}
	defer rows.Close()
	for rows.Next() {
		var id uuid.UUID
		var methods []string
		if err := rows.Scan(&id, &methods); err != nil {
			return nil, errutil.DatabaseErr("ListAuthMethods").WithErr(err)
		}
		out[id] = pmservice.IdentityDetails{Methods: methods}
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("ListAuthMethods").WithErr(err)
	}
	if metadata {
		attrs, err := accessstore.NewIdentityAttributesPostgres(conn).ListForActors(ctx, accessmodels.ActorIdentity, ids, nil, pgtx.Replica)
		if err != nil {
			return nil, err
		}
		for _, attr := range attrs {
			d := out[attr.ActorID]
			d.Metadata = append(d.Metadata, pmservice.IdentityMetadata{ID: attr.ID.String(), Key: attr.Key, Value: attr.Value})
			out[attr.ActorID] = d
		}
	}
	if lockouts {
		now := strconv.FormatInt(time.Now().UnixMilli(), 10)
		for _, id := range ids {
			members, err := p.w.Infra.KeyStore.SortedSetRangeByScore(ctx, keystore.PrefixIdentityLockoutIndex(id.String()), now, "+inf")
			if err != nil {
				return nil, err
			}
			d := out[id]
			seen := map[string]bool{}
			for _, key := range members {
				method, _, ok := strings.Cut(key, ":")
				if ok && method != "" && !seen[method] {
					d.LockedMethods = append(d.LockedMethods, method)
					seen[method] = true
				}
			}
			out[id] = d
		}
	}
	return out, nil
}

const projectIdentityActiveAccess = `coalesce(
 (SELECT m."isActive" FROM memberships m WHERE m.scope='organization' AND m."scopeOrgId"=$1 AND m."actorIdentityId"=i.id),
 EXISTS (SELECT 1 FROM memberships m JOIN identity_group_membership g ON g."groupId"=m."actorGroupId"
         WHERE m.scope='organization' AND m."scopeOrgId"=$1 AND m."isActive" AND g."identityId"=i.id)
)`

func projectIdentityOrgAccess(ctx context.Context, conn pgtx.Conn, org, id uuid.UUID) (bool, error) {
	var active bool
	err := conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM identities i WHERE i.id=$2 AND `+projectIdentityActiveAccess+`)`, org, id).Scan(&active)
	if err != nil {
		return false, errutil.DatabaseErr("Find actors with active org access").WithErr(err)
	}
	return active, nil
}

func (p projectIdentityDirectory) ActiveOrgAccess(ctx context.Context, org, id uuid.UUID) (bool, error) {
	return projectIdentityOrgAccess(ctx, pgtx.PoolConn(p.w.Infra.DB), org, id)
}

func (p projectIdentityDirectory) Available(ctx context.Context, scope accessmodels.Scope) ([]pmservice.IdentityFact, error) {
	rows, err := pgtx.PoolConn(p.w.Infra.DB).Reader(pgtx.Replica).Query(ctx, `
SELECT i.id,i.name FROM identities i WHERE i."projectId" IS NULL AND `+projectIdentityActiveAccess+`
AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.scope='project' AND m."scopeOrgId"=$1 AND m."scopeProjectId"=$2 AND m."actorIdentityId"=i.id)
`, scope.OrgID, scope.ProjectID)
	if err != nil {
		return nil, errutil.DatabaseErr("ListOrgLevelIdentitiesByIds").WithErr(err)
	}
	defer rows.Close()
	out := []pmservice.IdentityFact{}
	for rows.Next() {
		var f pmservice.IdentityFact
		if err := rows.Scan(&f.ID, &f.Name); err != nil {
			return nil, errutil.DatabaseErr("ListOrgLevelIdentitiesByIds").WithErr(err)
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("ListOrgLevelIdentitiesByIds").WithErr(err)
	}
	return out, nil
}

func (p projectIdentityDirectory) AssertOrgIdentityRead(ctx context.Context, actor *auth.Identity) error {
	return assertProjectOrgAction(ctx, p.w, actor, "read", "identity")
}

func (p projectIdentityDirectory) NewPrivilegeSystem(ctx context.Context, org uuid.UUID) (bool, error) {
	var enabled bool
	err := pgtx.PoolConn(p.w.Infra.DB).Reader(pgtx.Replica).QueryRow(ctx, `SELECT "shouldUseNewPrivilegeSystem" FROM organizations WHERE id=$1`, org).Scan(&enabled)
	if err != nil {
		return false, errutil.DatabaseErr("Find organization privilege system").WithErr(err)
	}
	return enabled, nil
}

func (p projectIdentityDirectory) changed(ctx context.Context, scope accessmodels.Scope) {
	meter := Resolve[*licenseservice.Metering](p.w, licenseMeteringName)
	meter.Emit(ctx, scope.OrgID.String(), license.MeterSecretIdentities)
	meter.Emit(ctx, scope.OrgID.String(), license.MeterPamIdentities)
	_, err := p.w.Infra.KeyStore.IncrementSeededWithExpiry(ctx, keystore.PrefixProjectFolderAccessRosterVersion(scope.ProjectID), time.Now().UnixMilli(), keystore.TTLProjectFolderAccessRosterVersion)
	if err != nil {
		p.w.Logger.WarnContext(ctx, "Failed to clear folder access roster cache", "projectId", scope.ProjectID, "error", err)
	}
}

type projectEncryption struct{ w *Wiring }

func (p projectEncryption) CurrentKey(ctx context.Context, projectID string) (pmservice.ProjectKMSKey, error) {
	id, err := Resolve[*kmssvc.DataKeys](p.w, KmsCoreDataKeys).ProjectSecretManagerKmsKeyID(ctx, projectID)
	if err != nil {
		return pmservice.ProjectKMSKey{}, err
	}
	key, err := Resolve[*kmssvc.KmsKeys](p.w, KmsCoreKeys).Get(ctx, id)
	if err != nil {
		return pmservice.ProjectKMSKey{}, err
	}
	return pmservice.ProjectKMSKey{ID: key.ID.String(), Name: key.Name, IsExternal: key.IsExternal}, nil
}

func (p projectEncryption) SwitchKey(ctx context.Context, projectID string, externalID *string) (pmservice.ProjectKMSKey, error) {
	keys := Resolve[*kmssvc.DataKeys](p.w, KmsCoreDataKeys)
	if externalID == nil {
		key, err := keys.UseInternalKms(ctx, projectID)
		if err != nil {
			return pmservice.ProjectKMSKey{}, err
		}
		return pmservice.ProjectKMSKey{ID: key.ID.String(), Name: key.Name, IsExternal: key.IsExternal}, nil
	}
	id, err := uuid.Parse(*externalID)
	if err != nil || len(*externalID) != 36 {
		return pmservice.ProjectKMSKey{}, errutil.NotFound("KMS with ID '%s' not found", *externalID)
	}
	key, err := keys.UseExternalKms(ctx, projectID, id)
	if err != nil {
		return pmservice.ProjectKMSKey{}, err
	}
	return pmservice.ProjectKMSKey{ID: key.ID.String(), Name: key.Name, IsExternal: key.IsExternal}, nil
}

func (p projectEncryption) ExportBackup(ctx context.Context, projectID string) (string, error) {
	return Resolve[*kmssvc.DataKeys](p.w, KmsCoreDataKeys).ProjectKeyBackup(ctx, projectID)
}

func (p projectEncryption) LoadBackup(ctx context.Context, projectID, backup string) (pmservice.ProjectKMSKey, error) {
	key, err := Resolve[*kmssvc.DataKeys](p.w, KmsCoreDataKeys).LoadProjectKeyBackup(ctx, projectID, backup)
	if err != nil {
		return pmservice.ProjectKMSKey{}, err
	}
	return pmservice.ProjectKMSKey{ID: key.ID.String(), Name: key.Name, IsExternal: key.IsExternal}, nil
}

type projectRoleProjects struct {
	*projectsservice.Service
	conn pgtx.Conn
}

func (p projectRoleProjects) DefaultRoleOnPrimary(ctx context.Context, id string) (string, error) {
	var role string
	err := p.conn.Reader(pgtx.Primary).QueryRow(ctx,
		`SELECT "defaultMembershipRole" FROM projects WHERE id = $1 AND "deleteAfter" IS NULL`, id).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Find project by ID").WithErr(err)
	}
	return role, nil
}

type projectAdminStores struct {
	conn        pgtx.Conn
	locks       accessstore.Locks
	memberships accessstore.Memberships
}

// TODO(port): access-control — use the transaction-bound membership service when available.
func (st projectAdminStores) AssertActiveOrgAccess(ctx context.Context, actor *auth.Identity) error {
	root := actor.RootOrgID
	if root == uuid.Nil {
		root = actor.OrgID
	}
	if err := st.locks.OrgAccess(ctx, root, []uuid.UUID{actor.ActorID}); err != nil {
		return err
	}
	var active bool
	err := st.conn.Reader(pgtx.Primary).QueryRow(ctx, `
SELECT coalesce(
  (SELECT m."isActive" FROM memberships m WHERE m.scope = 'organization' AND m."scopeOrgId" = $1 AND m."actorUserId" = $2),
  EXISTS (SELECT 1 FROM memberships m JOIN user_group_membership g ON g."groupId" = m."actorGroupId"
          WHERE m.scope = 'organization' AND m."scopeOrgId" = $1 AND m."isActive" AND g."userId" = $2)
)`, actor.OrgID, actor.ActorID).Scan(&active)
	if err != nil {
		return errutil.DatabaseErr("Find actors with active org access").WithErr(err)
	}
	if !active {
		return errutil.BadRequest("'%s' is no longer an active member of this organization, so access was not granted.", actor.ActorID)
	}
	return nil
}

func (st projectAdminStores) FindMember(ctx context.Context, scope accessmodels.Scope, actor accessmodels.Actor) (*accessmodels.Membership, error) {
	found, err := st.memberships.FindByActors(ctx, scope, []accessmodels.Actor{actor}, pgtx.Primary)
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

func (st projectAdminStores) Insert(ctx context.Context, member *accessmodels.Membership) error {
	return st.memberships.Insert(ctx, member)
}

func (st projectAdminStores) ReplaceRoles(ctx context.Context, id uuid.UUID, roles []accessmodels.RoleInput, now time.Time) error {
	if _, err := st.memberships.LockByIDs(ctx, []uuid.UUID{id}); err != nil {
		return err
	}
	current, err := st.memberships.FindByID(ctx, id, pgtx.Primary)
	if err != nil {
		return err
	}
	if current == nil {
		return errutil.NotFound("Membership with ID '%s' not found", id)
	}
	if err := current.ChangeRoles(roles, nil, now); err != nil {
		return err
	}
	_, err = st.memberships.Save(ctx, current)
	return err
}

type projectAdminNotifier struct{ w *Wiring }

// TODO(port): access-control — use the direct project-member directory when available.
func (n projectAdminNotifier) NotifyOrgAdminSelfGrant(ctx context.Context, project *projectmodels.Project, userID uuid.UUID) error {
	rows, err := n.w.Infra.DB.Replica().Query(ctx, `
SELECT u.id, u.username, coalesce(u.email, '')
FROM memberships m JOIN users u ON u.id = m."actorUserId"
WHERE m.scope = 'project' AND m."scopeProjectId" = $1 AND NOT u."isGhost"
  AND EXISTS (SELECT 1 FROM membership_roles r WHERE r."membershipId" = m.id AND (u.id = $2 OR r.role = 'admin'))
ORDER BY u.username`, project.ID(), userID)
	if err != nil {
		return errutil.DatabaseErr("Find project members").WithErr(err)
	}
	defer rows.Close()
	type recipient struct {
		id    uuid.UUID
		email string
	}
	var actorName string
	var recipients []recipient
	for rows.Next() {
		var r recipient
		var name string
		if err := rows.Scan(&r.id, &name, &r.email); err != nil {
			return errutil.DatabaseErr("Find project members").WithErr(err)
		}
		if r.id == userID {
			actorName = name
		} else {
			recipients = append(recipients, r)
		}
	}
	if err := rows.Err(); err != nil {
		return errutil.DatabaseErr("Find project members").WithErr(err)
	}
	if actorName == "" {
		return nil
	}
	notifications := make([]notificationservice.CreateInput, 0, len(recipients))
	var emails []string
	for _, r := range recipients {
		notifications = append(notifications, notificationservice.CreateInput{
			UserID: r.id.String(), OrgID: project.OrgID().String(), Type: notificationmodels.TypeDirectProjectAccessIssuedToAdmin,
			Title: "Direct Project Access Issued",
			Body:  fmt.Sprintf("The organization admin **%s** has self-issued direct access to the project **%s**.", actorName, project.Name()),
		})
		if r.email != "" {
			emails = append(emails, r.email)
		}
	}
	if err := Resolve[*notificationservice.Service](n.w, InAppNotificationsService).CreateUserNotifications(ctx, notifications); err != nil {
		return err
	}
	if len(emails) == 0 {
		return nil
	}
	_, err = Resolve[mail.Mailer](n.w, Mailer).SendMail(ctx, mail.Message{
		Template: mail.TemplateOrgAdminProjectDirectAccess, Recipients: emails,
		SubjectLine:   "Organization Admin Project Direct Access Issued",
		Substitutions: map[string]string{"projectName": project.Name(), "email": actorName},
	})
	return err
}

func (a projectListingRoles) AssertCreateOrgMember(ctx context.Context, actor *auth.Identity) error {
	return assertProjectOrgAction(ctx, a.w, actor, "create", "member")
}

type projectOrgAdminPermission struct{ w *Wiring }

func (a projectOrgAdminPermission) AssertAccessAllProjects(ctx context.Context, actor *auth.Identity) error {
	return assertProjectOrgAction(ctx, a.w, actor, "access-all-projects", "organization-admin-console")
}

func assertProjectOrgAction(ctx context.Context, w *Wiring, actor *auth.Identity, action, subject string) error {
	effective, err := auth.EffectiveActor(ctx, actor, "")
	if err != nil {
		return err
	}
	holder := accessmodels.Actor{ID: actor.ActorID, Kind: accessmodels.ActorKind(effective.Kind)}
	grants, err := Resolve[*accessservice.ActorGrants](w, ActorGrantsServiceName).Get(ctx, holder, accessmodels.OrgScope(actor.OrgID))
	if err != nil {
		return err
	}
	if !grants.HasMembership() {
		return errutil.Forbidden("You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.", actor.OrgID, holder.Kind)
	}
	var sets [][]casl.Rule
	for _, grant := range grants.Active(time.Now()) {
		slug, builtIn := grant.BuiltInSlug()
		switch {
		case !builtIn:
			rules, err := grant.CustomRules()
			if err != nil {
				return err
			}
			sets = append(sets, rules)
		case slug == "admin":
			sets = append(sets, []casl.Rule{{Subject: casl.StringList{subject}, Action: casl.StringList{action}}})
		case slug == "member":
			if subject == "identity" && action == "read" {
				sets = append(sets, []casl.Rule{{Subject: casl.StringList{subject}, Action: casl.StringList{action}}})
			}
		case slug == "no-access":
		default:
			return errutil.NotFound("Organization role '%s' not found", slug).WithName("OrgRoleInvalid")
		}
	}
	rules := casl.MergeRules(sets...)
	if _, delegated := actor.DelegatedOAuthScopes(); delegated {
		rules = casl.NarrowRules(rules, nil)
	}
	ability, err := casl.NewAbility(rules)
	if err != nil {
		return err
	}
	if err := ability.Assert(action, subject, nil); err != nil {
		var refusal *errutil.Error
		if errors.As(err, &refusal) {
			return auditlog.Denied(refusal, auditlog.Denial{Action: action, Subject: subject})
		}
		return err
	}
	return nil
}

func (a projectListingRoles) ListCustomRoles(ctx context.Context, projectIDs []string) ([]pmservice.ListedRole, error) {
	roles, err := Resolve[*accessservice.Roles](a.w, RolesServiceName).ListProjectRoles(ctx, projectIDs)
	if err != nil {
		return nil, err
	}
	out := make([]pmservice.ListedRole, 0, len(roles))
	for _, role := range roles {
		record := role.Record()
		out = append(out, pmservice.ListedRole{ID: record.ID, ProjectID: record.Owner.ProjectID, Name: record.Name,
			Slug: record.Slug, Description: record.Description, Permissions: record.Permissions,
			CreatedAt: record.CreatedAt, UpdatedAt: record.UpdatedAt, Version: 1})
	}
	return out, nil
}

type projectPermissionView struct{ w *Wiring }

func (a projectPermissionView) ProjectGrants(ctx context.Context, actor accessmodels.Actor, orgID uuid.UUID, id string) (accessmodels.ActorGrants, error) {
	return Resolve[*accessservice.ActorGrants](a.w, ActorGrantsServiceName).GetCachedProjectGrants(ctx, actor, orgID, id)
}

// TODO(port): secrets — replace this primary read with the Secrets folder grant resolver.
func (a projectPermissionView) FolderGrants(ctx context.Context, actor accessmodels.Actor, projectID string) ([]pmservice.FolderGrant, error) {
	args := pgx.NamedArgs{"projectId": projectID, "actorId": actor.ID, "isUser": actor.Kind == accessmodels.ActorUser}
	rows, err := pgtx.PoolConn(a.w.Infra.DB).Reader(pgtx.Primary).Query(ctx, `
WITH RECURSIVE held AS (
	SELECT ap.id, ap."folderId", ap.role, coalesce(ap."appliesToSubfolders", false) AS recursive
	FROM additional_privileges ap
	WHERE ap."projectId" = @projectId AND ap."folderId" IS NOT NULL AND ap.role <> ''
	  AND (CASE WHEN @isUser THEN ap."actorUserId" ELSE ap."actorIdentityId" END) = @actorId
	  AND (NOT ap."isTemporary" OR ap."temporaryAccessEndTime" > CURRENT_TIMESTAMP)
), paths AS (
	SELECT h.id, h.role, h.recursive, e.slug, f."envId", f."parentId",
	       CASE WHEN f."parentId" IS NULL THEN '' ELSE '/' || f.name END AS path, 0 AS depth
	FROM held h JOIN secret_folders f ON f.id = h."folderId"
	JOIN project_environments e ON e.id = f."envId"
	WHERE e."projectId" = @projectId AND e."deleteAfter" IS NULL
	UNION ALL
	SELECT x.id, x.role, x.recursive, x.slug, p."envId", p."parentId",
	       (CASE WHEN p."parentId" IS NULL THEN '' ELSE '/' || p.name END) || x.path, x.depth + 1
	FROM paths x JOIN secret_folders p ON p.id = x."parentId" AND p."envId" = x."envId"
	WHERE x.depth <= 20
)
SELECT DISTINCT ON (id) id, role, recursive, slug, path, depth
FROM paths ORDER BY id, depth DESC`, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Find folder locations").WithErr(err)
	}
	defer rows.Close()
	var out []pmservice.FolderGrant
	for rows.Next() {
		var grant pmservice.FolderGrant
		var depth int
		if err := rows.Scan(&grant.ID, &grant.Role, &grant.Recursive, &grant.Environment, &grant.Path, &depth); err != nil {
			return nil, errutil.DatabaseErr("Find folder locations").WithErr(err)
		}
		if depth > 20 {
			return nil, errutil.DatabaseErr("Find folder locations").WithErr(errors.New("maximum folder depth of 20 exceeded"))
		}
		if grant.Path == "" {
			grant.Path = "/"
		}
		out = append(out, grant)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Find folder locations").WithErr(err)
	}
	return out, nil
}

// TODO(port): identities and users — use the actor readers once they serve these fields.
func (a projectPermissionView) AssumedActor(ctx context.Context, assumed *auth.AssumedPrivilegeDetails) (*pmservice.AssumedActor, error) {
	db := pgtx.PoolConn(a.w.Infra.DB).Reader(pgtx.Replica)
	out := &pmservice.AssumedActor{ID: assumed.ActorID, Type: assumed.ActorType}
	var err error
	label := "User"
	if assumed.ActorType == auth.ActorTypeIdentity {
		label = "Identity"
		err = db.QueryRow(ctx, `SELECT name FROM identities WHERE id = $1`, out.ID).Scan(&out.Name)
	} else {
		err = db.QueryRow(ctx, `SELECT trim(coalesce("firstName", '') || ' ' || coalesce("lastName", '')), coalesce(email, '')
FROM users WHERE id = $1`, out.ID).Scan(&out.Name, &out.Email)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errutil.NotFound("%s with ID %s not found", label, out.ID)
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Find assumed actor").WithErr(err)
	}
	out.Name = strings.TrimSpace(out.Name)
	return out, nil
}

// TODO(port): kms-core; resolve the key through the transaction-bound KMS summary API.
type projectCreationKMS struct {
	tx pgtx.Runner[kmsstore.KeyStore]
}

func (k projectCreationKMS) ValidateProjectKey(ctx context.Context, tx *pgtx.Tx, actor *auth.Identity, rawID string) (uuid.UUID, error) {
	id, err := uuid.Parse(rawID)
	if err != nil {
		return uuid.Nil, errutil.NotFound("KMS with ID '%s' not found", rawID)
	}
	err = k.tx.Within(tx).Run(ctx, func(ctx context.Context, store kmsstore.KeyStore, _ *pgtx.Tx) error {
		key, err := store.FindByID(ctx, id)
		if err != nil {
			return err
		}
		if key == nil {
			return errutil.NotFound("KMS with ID '%s' not found", rawID)
		}
		if key.OrgID != actor.OrgID {
			return errutil.Forbidden("KMS does not belong in the organization")
		}
		if !key.IsExternal() {
			return errutil.BadRequest("Only an external KMS key can be assigned to a project")
		}
		return nil
	})
	return id, err
}

type projectTelemetry struct{ w *Wiring }

func (t projectTelemetry) RecordRoleChange(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, props map[string]any) {
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: event, DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName, Properties: props,
	})
}

func (t projectTelemetry) ProjectCreated(ctx context.Context, actor *auth.Identity, project *projectmodels.Project) {
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.EventProjectCreated, DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName,
		Properties: map[string]any{"orgId": project.OrgID().String(), "name": project.Name(), "projectType": project.Type()},
	})
}

type projectWritePlan struct{ w *Wiring }

func (p projectWritePlan) Plan(ctx context.Context, orgID uuid.UUID) *license.Plan {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName).GetPlan(ctx, orgID.String())
}

func (p projectWritePlan) ResourceLimits(ctx context.Context, orgID uuid.UUID) license.ResourceLimits {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName).GetResourceLimits(ctx, orgID.String())
}

// TODO(port): projects; use the product-specific Projects Core permission resolver.
type projectWritePermission struct{ w *Wiring }

func (p projectWritePermission) CanCreate(ctx context.Context, actor *auth.Identity) (bool, error) {
	org := projectOrgPermission{orgAuditLogRules{p.w.Services.Platform.Permission}}
	if err := org.AssertMember(ctx, actor); err != nil {
		return false, err
	}
	roles, err := org.rules.roles(ctx, actor)
	if err != nil {
		return false, err
	}
	if _, scoped := actor.DelegatedOAuthScopes(); scoped || (!orgRolesCan(roles, "create", "workspace") && !orgRolesCan(roles, "create", "project")) {
		return false, errutil.Forbidden("You don't have permission to create a project")
	}
	return orgRolesCan(roles, "read", "kms"), nil
}

type projectWriteRules struct {
	result *permission.GetProjectPermissionResult
	admin  bool
}

func (p projectWriteRules) Assert(action, subject string, fields map[string]any) error {
	return p.result.Permission.Rules.Assert(action, subject, fields)
}

func (p projectWriteRules) HasRole(slug string) bool { return p.result.HasRole(slug) }
func (p projectWriteRules) HasBuiltInAdmin() bool    { return p.admin }

func (p projectWritePermission) ProjectRules(ctx context.Context, actor *auth.Identity, id string) (pmservice.ProjectRules, error) {
	result, err := p.w.Services.Platform.Permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ActorOrgID: actor.OrgID, ActorAuthMethod: actor.AuthMethod,
		ProjectID: id, ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		var refusal *errutil.Error
		if errors.As(err, &refusal) && strings.HasPrefix(refusal.Message, "You are not a member of this project") {
			return nil, refusal.WithName("ProjectMembershipNotFound")
		}
		return nil, err
	}
	effective, err := auth.EffectiveActor(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	actorID, err := uuid.Parse(effective.ID)
	if err != nil {
		return nil, err
	}
	grants, err := Resolve[*accessservice.ActorGrants](p.w, ActorGrantsServiceName).GetCachedProjectGrants(
		ctx, accessmodels.Actor{Kind: accessmodels.ActorKind(effective.Kind), ID: actorID}, actor.OrgID, id)
	if err != nil {
		return nil, err
	}
	return projectWriteRules{result: result, admin: grants.HasActiveBuiltInRole("admin", time.Now())}, nil
}

type projectWriteLock struct{ keyStore keystore.KeyStore }

func (l projectWriteLock) Lock(ctx context.Context, id string) (func(context.Context) error, error) {
	lock, err := l.keyStore.AcquireLock(ctx, []string{keystore.PrefixProjectDeleteLock(id)}, 30*time.Second, &keystore.LockSettings{NoRetry: true})
	if err != nil {
		return nil, err
	}
	return lock.Release, nil
}

type projectWriteQueries struct{ conn pgtx.Conn }

func (p projectWriteQueries) LockCreation(ctx context.Context, orgID uuid.UUID) error {
	return p.conn.LockID(ctx, keystore.PgLockCreateProject(orgID.String()))
}

// TODO(port): access-control; add the creator through the transaction-bound membership service.
func (p projectWriteQueries) AddCreator(ctx context.Context, project *projectmodels.Project, actor *auth.Identity) error {
	var user, identity *uuid.UUID
	switch actor.Actor {
	case auth.ActorTypeUser:
		user = &actor.ActorID
	case auth.ActorTypeIdentity:
		identity = &actor.ActorID
	default:
		return errutil.BadRequest("Invalid actor provided")
	}
	_, err := p.conn.Writer().Exec(ctx, `WITH member AS (
		INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "actorUserId", "actorIdentityId")
		VALUES ('project', $1, $2, $3, $4) RETURNING id
	) INSERT INTO membership_roles (role, "membershipId") SELECT 'admin', id FROM member`,
		project.OrgID(), project.ID(), user, identity)
	if err != nil {
		return errutil.DatabaseErr("Failed to assign project creator").WithErr(err)
	}
	return nil
}

// TODO(port): secrets; write project environments and root folders through their owning services.
func (p projectWriteQueries) DefaultEnvironments(ctx context.Context, id string) ([]pmservice.Environment, error) {
	rows, err := p.conn.Writer().Query(ctx, `WITH envs AS (
		INSERT INTO project_environments (name, slug, "projectId", position)
		VALUES ('Development', 'dev', $1, 1), ('Staging', 'staging', $1, 2), ('Production', 'prod', $1, 3)
		RETURNING id, name, slug, position
	), roots AS (INSERT INTO secret_folders (name, "envId", version) SELECT 'root', id, 1 FROM envs)
	SELECT id, name, slug FROM envs ORDER BY position`, id)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to provision default environments").WithErr(err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[pmservice.Environment])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to provision default environments").WithErr(err)
	}
	return out, nil
}

func (p projectWriteQueries) CountProjects(ctx context.Context, orgID uuid.UUID, kind projectmodels.Type, tree bool) (int, error) {
	var count int
	err := p.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(*) FROM projects
		WHERE type = $2 AND "deleteAfter" IS NULL
		  AND ("orgId" = $1 OR ($3 AND "orgId" IN (SELECT id FROM organizations WHERE "rootOrgId" = $1)))`, orgID, kind, tree).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count active projects").WithErr(err)
	}
	return count, nil
}

// TODO(port): app-connections; count connections through the transaction-bound app connections service.
func (p projectWriteQueries) CountAppConnections(ctx context.Context, root uuid.UUID, projectID string) (used, adding int, err error) {
	err = p.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT
		count(*) FILTER (WHERE p."deleteAfter" IS NULL), count(*) FILTER (WHERE c."projectId" = $2)
		FROM app_connections c LEFT JOIN projects p ON p.id = c."projectId"
		WHERE c."orgId" = $1 OR c."orgId" IN (SELECT id FROM organizations WHERE "rootOrgId" = $1)`,
		root, projectID).Scan(&used, &adding)
	if err != nil {
		return 0, 0, errutil.DatabaseErr("Failed to count app connections").WithErr(err)
	}
	return used, adding, nil
}

// TODO(port): organizations; read the active Certificate Manager project and sharing setting from Organizations.
func (p projectWriteQueries) DefaultCertProject(ctx context.Context, orgID uuid.UUID) (string, error) {
	var id string
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT coalesce("defaultCertManagerProjectId", '') FROM organizations WHERE id = $1`, orgID).Scan(&id)
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find active Certificate Manager project").WithErr(err)
	}
	return id, nil
}

func (p projectWriteQueries) SharedTargets(ctx context.Context, orgID uuid.UUID, id string) ([]string, error) {
	rows, err := p.conn.Reader(pgtx.Primary).Query(ctx, `SELECT name FROM (
		SELECT DISTINCT p.id, p.name FROM project_folder_grants g
		JOIN secret_folders f ON f.id = g."sourceFolderId"
		JOIN project_environments e ON e.id = f."envId"
		JOIN projects p ON p.id = g."targetProjectId"
		WHERE g."sourceProjectId" = $1 AND e."deleteAfter" IS NULL AND p."deleteAfter" IS NULL
		  AND EXISTS (SELECT 1 FROM organizations WHERE id = $2 AND "allowCrossProjectSecretSharing")
	) targets`, id, orgID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find projects shared with").WithErr(err)
	}
	targets, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find projects shared with").WithErr(err)
	}
	return targets, nil
}

// TODO(port): access-control; resolve the role through its owning service.
func (p projectWriteQueries) FindRoleID(ctx context.Context, projectID, slug string) (string, error) {
	var id string
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT id::text FROM roles WHERE "projectId" = $1 AND slug = $2`, projectID, slug).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to resolve project role").WithErr(err)
	}
	return id, nil
}

type projectLifecycle struct{ w *Wiring }

// TODO(port): honey-tokens; revoke provider credentials before hiding the project.
func (p projectLifecycle) BeforeDelete(ctx context.Context, id string) error {
	var found bool
	err := p.w.Infra.DB.Primary().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM honey_tokens WHERE "projectId" = $1 AND status <> 'revoked')`, id).Scan(&found)
	if err != nil {
		return errutil.DatabaseErr("Failed to check project honey tokens").WithErr(err)
	}
	if found {
		return errutil.NotImplemented("Project deletion with unrevoked honey tokens is not implemented")
	}
	return nil
}

// TODO(port): dynamic-secrets; requeue expired lease revocations before restoring.
func (p projectLifecycle) BeforeRestore(ctx context.Context, project *projectmodels.Project, plan *license.Plan) error {
	var found bool
	err := p.w.Infra.DB.Primary().QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM dynamic_secret_leases l JOIN dynamic_secrets d ON d.id = l."dynamicSecretId"
		JOIN secret_folders f ON f.id = d."folderId" JOIN project_environments e ON e.id = f."envId"
		WHERE e."projectId" = $1 AND l."expireAt" <= now()
	)`, project.ID()).Scan(&found)
	if err != nil {
		return errutil.DatabaseErr("Failed to check expired project leases").WithErr(err)
	}
	if found {
		return errutil.NotImplemented("Project restore with expired dynamic secret leases is not implemented")
	}
	return p.checkRestoreLimits(ctx, project, plan)
}

func (p projectLifecycle) checkRestoreLimits(ctx context.Context, project *projectmodels.Project, plan *license.Plan) error {
	for _, limit := range []struct {
		key            license.PlanLimit
		table, message string
	}{
		{license.LimitHoneyTokens, "honey_tokens", "Failed to restore project due to honey token limit reached. Upgrade plan or revoke an existing honey token."},
		{license.LimitSecretSyncs, "secret_syncs", "Failed to restore project due to secret sync limit reached. Upgrade plan or remove an existing secret sync."},
	} {
		if !plan.IsLimited(limit.key) {
			continue
		}
		var used, adding int
		err := p.w.Infra.DB.Primary().QueryRow(ctx, `SELECT
			count(*) FILTER(WHERE p."deleteAfter" IS NULL), count(*) FILTER(WHERE p.id = $1)
			FROM `+limit.table+` r JOIN projects p ON p.id = r."projectId" WHERE p."orgId" = $2`,
			project.ID(), project.OrgID()).Scan(&used, &adding)
		if err != nil {
			return errutil.DatabaseErr("Failed to check restore limits").WithErr(err)
		}
		if adding > 0 && plan.Exceeds(limit.key, used, adding) {
			return errutil.BadRequest("%s", limit.message)
		}
	}
	return nil
}

func (p projectLifecycle) InvalidateProject(ctx context.Context, id string) error {
	return (secretCache{db: p.w.Infra.DB, keyStore: p.w.Infra.KeyStore}).InvalidateProject(ctx, id)
}

type projectOrgPermission struct{ rules orgAuditLogRules }

func (p projectOrgPermission) AssertMember(ctx context.Context, actor *auth.Identity) error {
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	roles, err := p.rules.roles(ctx, actor)
	if err != nil {
		return err
	}
	if len(roles) == 0 {
		return errutil.Forbidden(
			"You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
			actor.OrgID, actor.Actor)
	}
	return nil
}

func (p projectOrgPermission) AssertAccessAllProjects(ctx context.Context, actor *auth.Identity) error {
	return p.rules.assert(ctx, actor, "access-all-projects", "organization-admin-console")
}

type projectAccess struct{ permission *permission.Service }

// TODO(port): secrets — for a service token the TS service also applies folder grants
// (getProjectPermissionWithFolderGrants).
func (p projectAccess) AssertProjectAccess(ctx context.Context, actor *auth.Identity, projectID string) error {
	_, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	return err
}

// TODO(port): access-control — membershipService.pageReachableProjects; queries its tables directly until it lands.
type projectMemberships struct{ db pg.DB }

func (m projectMemberships) PageReachableProjects(ctx context.Context, page pmservice.ReachablePage) ([]string, int, error) {
	if len(page.OrgIDs) == 0 {
		return []string{}, 0, nil
	}
	actorColumn, groupTable, groupActorColumn := `"actorIdentityId"`, "identity_group_membership", `"identityId"`
	if page.Member.IsUser {
		actorColumn, groupTable, groupActorColumn = `"actorUserId"`, "user_group_membership", `"userId"`
	}
	rows, err := m.db.Replica().Query(ctx, `
		WITH matching AS (
			SELECT p.id, p.name FROM projects p
			WHERE p."orgId" = ANY(@orgIds::uuid[]) AND p."deleteAfter" IS NULL AND (@type = '' OR p.type = @type)
				AND p.id IN (
					SELECT m."scopeProjectId" FROM memberships m
					WHERE m.scope = 'project' AND m."scopeProjectId" IS NOT NULL
						AND (m.`+actorColumn+` = @memberId OR m."actorGroupId" IN (
							SELECT g."groupId" FROM `+groupTable+` g WHERE g.`+groupActorColumn+` = @memberId)))
		)
		SELECT page.id, total.count
		FROM (SELECT count(*) AS count FROM matching) total
		LEFT JOIN LATERAL (
			SELECT id, name FROM matching ORDER BY lower(name) ASC, id ASC LIMIT @limit OFFSET @offset
		) page ON true
		ORDER BY lower(page.name) ASC, page.id ASC`,
		pgx.NamedArgs{
			"orgIds": page.OrgIDs, "type": string(page.Type), "memberId": page.Member.ID,
			"limit": page.Limit, "offset": page.Offset,
		})
	if err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to list projects").WithErrf("projectMemberships.PageReachableProjects: %w", err)
	}
	defer rows.Close()
	ids, total := []string{}, 0
	for rows.Next() {
		var id *string
		if err := rows.Scan(&id, &total); err != nil {
			return nil, 0, errutil.DatabaseErr("Failed to list projects").WithErrf("projectMemberships.PageReachableProjects: %w", err)
		}
		if id != nil {
			ids = append(ids, *id)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to list projects").WithErrf("projectMemberships.PageReachableProjects: %w", err)
	}
	return ids, total, nil
}

// TODO(port): organizations, access-control — organizationsService.listUserOrganizationsWithSubOrgs
// and membershipService.findOrgsWithActiveMembership; queries their tables directly until they land.
func (m projectMemberships) ActiveSubOrgIDs(ctx context.Context, userID, orgID uuid.UUID) ([]uuid.UUID, error) {
	// A sub-org counts when the user's own accepted row there is active, or, without one, when
	// a group of theirs holds an accepted, active row.
	rows, err := m.db.Replica().Query(ctx, `
		WITH reaching AS (
			SELECT m."scopeOrgId", m."actorUserId", m."isActive", m.status FROM memberships m
			WHERE m.scope = 'organization'
				AND (m."actorUserId" = @userId OR m."actorGroupId" IN (
					SELECT g."groupId" FROM user_group_membership g WHERE g."userId" = @userId))
		), accepted AS (
			SELECT * FROM reaching WHERE status = 'accepted' OR status IS NULL
		)
		SELECT o.id FROM organizations o
		JOIN organizations root ON root.id = o."rootOrgId"
		WHERE root.id = @orgId AND root."rootOrgId" IS NULL
			AND EXISTS (SELECT 1 FROM reaching r WHERE r."scopeOrgId" = root.id AND r."actorUserId" IS NOT NULL)
			AND CASE WHEN EXISTS (SELECT 1 FROM accepted a WHERE a."scopeOrgId" = o.id AND a."actorUserId" IS NOT NULL)
				THEN EXISTS (SELECT 1 FROM accepted a WHERE a."scopeOrgId" = o.id AND a."actorUserId" IS NOT NULL AND a."isActive")
				ELSE EXISTS (SELECT 1 FROM accepted a WHERE a."scopeOrgId" = o.id AND a."isActive")
			END
		ORDER BY o.id`, pgx.NamedArgs{"userId": userID, "orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organizations").WithErrf("projectMemberships.ActiveSubOrgIDs: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organizations").WithErrf("projectMemberships.ActiveSubOrgIDs: %w", err)
	}
	return ids, nil
}

// TODO(port): secrets — secretsEnvironmentService; queries project_environments directly until it lands.
type projectEnvironments struct{ db pg.DB }

func (e projectEnvironments) FindLive(ctx context.Context, projectIDs []string) (map[string][]pmservice.Environment, error) {
	byProject := map[string][]pmservice.Environment{}
	if len(projectIDs) == 0 {
		return byProject, nil
	}
	rows, err := e.db.Replica().Query(ctx, `
		SELECT "projectId", id, slug, name FROM project_environments
		WHERE "projectId" = ANY(@ids::text[]) AND "deleteAfter" IS NULL
		ORDER BY "projectId" ASC, position ASC`, pgx.NamedArgs{"ids": projectIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load environments").WithErrf("projectEnvironments.FindLive: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var projectID string
		var env pmservice.Environment
		if err := rows.Scan(&projectID, &env.ID, &env.Slug, &env.Name); err != nil {
			return nil, errutil.DatabaseErr("Failed to load environments").WithErrf("projectEnvironments.FindLive: %w", err)
		}
		byProject[projectID] = append(byProject[projectID], env)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to load environments").WithErrf("projectEnvironments.FindLive: %w", err)
	}
	return byProject, nil
}

func (e projectEnvironments) FindDeleted(ctx context.Context, projectID string) ([]pmservice.DeletedEnvironment, error) {
	rows, err := e.db.Replica().Query(ctx, `
		SELECT e.id, e.slug, e.name, e."deleteAfter", e."softDeletedAt",
			u.id, u.email, u.username, u."firstName", u."lastName", i.id, i.name
		FROM project_environments e
		LEFT JOIN users u ON e."deletedByUserId" = u.id
		LEFT JOIN identities i ON e."deletedByIdentityId" = i.id
		WHERE e."projectId" = @projectId AND e."deleteAfter" IS NOT NULL AND e."softDeletedAt" IS NOT NULL
		ORDER BY e.position ASC`, pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load environments").WithErrf("projectEnvironments.FindDeleted: %w", err)
	}
	defer rows.Close()
	deleted := []pmservice.DeletedEnvironment{}
	for rows.Next() {
		var env pmservice.DeletedEnvironment
		var userID, identityID *uuid.UUID
		var user projectmodels.DeletedByView
		var identityName *string
		if err := rows.Scan(&env.ID, &env.Slug, &env.Name, &env.DeleteAfter, &env.SoftDeletedAt,
			&userID, &user.Email, &user.Username, &user.FirstName, &user.LastName, &identityID, &identityName); err != nil {
			return nil, errutil.DatabaseErr("Failed to load environments").WithErrf("projectEnvironments.FindDeleted: %w", err)
		}
		switch {
		case userID != nil:
			user.Type, user.ID = projectmodels.DeletedByUser, *userID
			env.DeletedBy = &user
		case identityID != nil:
			by := projectmodels.DeletedByView{Type: projectmodels.DeletedByIdentity, ID: *identityID}
			if identityName != nil {
				by.Name = *identityName
			}
			env.DeletedBy = &by
		}
		deleted = append(deleted, env)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to load environments").WithErrf("projectEnvironments.FindDeleted: %w", err)
	}
	return deleted, nil
}
