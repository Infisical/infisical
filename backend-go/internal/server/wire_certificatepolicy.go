package server

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	cphandler "github.com/infisical/api/internal/domain/certificates/certificatepolicy/handler"
	cpservice "github.com/infisical/api/internal/domain/certificates/certificatepolicy/service"
	cpstore "github.com/infisical/api/internal/domain/certificates/certificatepolicy/store"
	cmiservice "github.com/infisical/api/internal/domain/certificates/certmanagerinstance/service"
	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const CertificatePolicyName = "certificates/certificatepolicy"

func init() {
	var handler *cphandler.Handler
	RegisterDomain(Domain{
		Name: CertificatePolicyName,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := cpservice.New(ctx, w.Logger, &cpservice.Deps{
				Store: cpstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) cpservice.Stores {
					return cpservice.Stores{Policies: cpstore.NewPostgres(conn), Grants: pkiResourceGrants{conn: conn, resourceType: pkiResourceCertificatePolicy}}
				}),
				Permission:   certificatePolicyPermission{w.Services.Platform.Permission},
				Access:       pkiResourceAccess{w: w, conn: pgtx.PoolConn(w.Infra.DB), resourceType: pkiResourceCertificatePolicy, label: "certificate policy"},
				Applications: pkiApplicationPermission{},
				Projects:     projectOrgs{conn: pgtx.PoolConn(w.Infra.DB)},
				Limits:       orgResourceLimits{w},
				FIPSEnabled:  w.Infra.Config.FipsEnabled,
			})
			handler = cphandler.New(svc, certManagerProjects{w}, projectAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager/certificate-policies", handler.Register)
		},
	})
}

const pkiResourceCertificatePolicy = "certificate-policy"

// certManagerProjects resolves the instance service on use, since domains build in registration order.
type certManagerProjects struct{ w *Wiring }

func (p certManagerProjects) ResolveProject(ctx context.Context, actor *auth.Identity, explicitProjectID, cookieProjectID string) (string, error) {
	return Resolve[*cmiservice.Service](p.w, CertManagerInstanceName).ResolveProject(ctx, actor, explicitProjectID, cookieProjectID)
}

type projectAudit struct{ audit *auditlog.Service }

func (a projectAudit) Record(ctx context.Context, actor *auth.Identity, projectID string, event auditlog.Event) error {
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: event, ProjectID: projectID})
}

type orgResourceLimits struct{ w *Wiring }

func (l orgResourceLimits) GetResourceLimits(ctx context.Context, orgID uuid.UUID) (licensemodels.ResourceLimits, error) {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetResourceLimits(ctx, orgID.String()), nil
}

type certificatePolicyPermission struct{ permission *permission.Service }

func (p certificatePolicyPermission) ability(ctx context.Context, actor *auth.Identity, projectID string) (*gocasl.Ability, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	if err != nil {
		return nil, err
	}
	return result.Permission.Ability, nil
}

func (p certificatePolicyPermission) Assert(ctx context.Context, actor *auth.Identity, projectID string, action cpservice.ProjectAction, name string) error {
	ability, err := p.ability(ctx, actor, projectID)
	if err != nil {
		return err
	}
	caslAction := project.CertPolicyActionRead
	if action == cpservice.ProjectCreate {
		caslAction = project.CertPolicyActionCreate
	}
	subject := project.CertificatePolicySubject{Name: name}
	if !gocasl.Can(ability, caslAction, subject) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubCertificatePolicies).WithName("PermissionDenied")
	}
	return nil
}

func (p certificatePolicyPermission) ReadableFilter(ctx context.Context, actor *auth.Identity, projectID string) (func(string) bool, error) {
	ability, err := p.ability(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return func(name string) bool {
		return gocasl.Can(ability, project.CertPolicyActionRead, project.CertificatePolicySubject{Name: name})
	}, nil
}

// TODO(port): pki-applications — application-scoped reads are not ported yet.
type pkiApplicationPermission struct{}

func (pkiApplicationPermission) AssertRead(context.Context, *auth.Identity, string, string) error {
	return errutil.NotImplemented("Reading a certificate policy through an application is not supported yet.")
}

// TODO(port): projects — the project store is not ported yet, so the owning org is read directly.
type projectOrgs struct{ conn pgtx.Conn }

func (p projectOrgs) OrgID(ctx context.Context, projectID string) (*uuid.UUID, error) {
	var orgID uuid.UUID
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project").WithErrf("projectOrgs.OrgID(project=%s): %w", projectID, err)
	}
	return &orgID, nil
}

// pkiResourceAccess ports PkiResourcePermissionService for built-in resource roles: Admin (read, edit, delete) and
// Operator (read, edit) on the resource; a project Admin or member can read it.
// TODO(port): certificates-core — replace with the cert-manager resource permission service once ported.
type pkiResourceAccess struct {
	w            *Wiring
	conn         pgtx.Conn
	resourceType string
	label        string
}

const notCertManagerMember = "You are not a member of Certificate Manager."

func holdsLiveProductRole(grants access.ActorGrants, now time.Time) bool {
	for _, m := range grants.Memberships() {
		if !m.IsActive() {
			continue
		}
		for _, r := range m.ActiveRoles(now) {
			if r.EffectiveSlug() != "no-access" {
				return true
			}
		}
	}
	return false
}

func (a pkiResourceAccess) grants(ctx context.Context, actor *auth.Identity, scope access.Scope) (access.ActorGrants, error) {
	return Resolve[*accessservice.ActorGrants](a.w, ActorGrantsServiceName).Get(ctx, access.Actor{Kind: access.ActorKind(actor.Actor), ID: actor.ActorID}, scope)
}

func (a pkiResourceAccess) Assert(ctx context.Context, actor *auth.Identity, projectID string, resourceID uuid.UUID, name string, action cpservice.ResourceAction) error {
	now := time.Now()
	product, err := a.grants(ctx, actor, access.ProjectScope(actor.OrgID, projectID))
	if err != nil {
		return err
	}
	if !holdsLiveProductRole(product, now) {
		return errutil.Forbidden(notCertManagerMember).WithName("PermissionDenied")
	}
	resource, err := a.grants(ctx, actor, access.ResourceScope(actor.OrgID, projectID, a.resourceType, strings.ToLower(resourceID.String())))
	if err != nil {
		return err
	}
	isAdmin := resource.HasActiveBuiltInRole("admin", now)
	isOperator := resource.HasActiveBuiltInRole("operator", now)
	target := fmt.Sprintf("%s '%s'", a.label, name)
	suffix := fmt.Sprintf(" An Admin of this %s can grant it under Manage Access, and a Product Admin can use Get admin access to become one.", a.label)
	switch action {
	case cpservice.ResourceEdit:
		if isAdmin || isOperator {
			return nil
		}
		return errutil.Forbidden("You need Operator or Admin access on %s to change it.%s", target, suffix).WithName("PermissionDenied")
	case cpservice.ResourceDelete:
		if isAdmin {
			return nil
		}
		return errutil.Forbidden("You need Admin access on %s to delete it.%s", target, suffix).WithName("PermissionDenied")
	}
	return errutil.Forbidden("You are not allowed to %s on %s", action, target).WithName("PermissionDenied")
}

func (a pkiResourceAccess) EditableIDs(ctx context.Context, actor *auth.Identity, projectID string) ([]string, error) {
	product, err := a.grants(ctx, actor, access.ProjectScope(actor.OrgID, projectID))
	if err != nil {
		return nil, err
	}
	if !holdsLiveProductRole(product, time.Now()) {
		return nil, errutil.Forbidden(notCertManagerMember).WithName("PermissionDenied")
	}
	// Reads the primary, as TS does, so a grant just made is seen.
	rows, err := a.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT DISTINCT m."scopeResourceId" FROM memberships m
		JOIN membership_roles r ON r."membershipId" = m.id
		WHERE m.scope = 'resource' AND m."scopeProjectId" = @projectId AND m."scopeResourceType" = @resourceType
		  AND m."isActive" AND m."scopeResourceId" IS NOT NULL
		  AND (m."actorUserId" = @actorId OR m."actorIdentityId" = @actorId
		       OR m."actorGroupId" IN (SELECT "groupId" FROM user_group_membership WHERE "userId" = @actorId AND NOT "isPending"))
		  AND r."customRoleId" IS NULL AND r.role IN ('admin', 'operator')
		  AND (NOT r."isTemporary" OR (r."temporaryAccessStartTime" <= now() AND r."temporaryAccessEndTime" > now()))`,
		pgx.NamedArgs{"projectId": projectID, "resourceType": a.resourceType, "actorId": actor.ActorID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list editable resources").WithErrf("pkiResourceAccess.EditableIDs(project=%s): %w", projectID, err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list editable resources").WithErrf("pkiResourceAccess.EditableIDs(project=%s): %w", projectID, err)
	}
	return ids, nil
}

// pkiResourceGrants writes resource-scoped memberships in the caller's transaction.
// TODO(port): certificates-core — replace with the access-control membership service once it writes resource scopes.
type pkiResourceGrants struct {
	conn         pgtx.Conn
	resourceType string
}

func (g pkiResourceGrants) GrantCreatorFullAccess(ctx context.Context, actor *auth.Identity, projectID string, resourceID uuid.UUID) error {
	column := `"actorUserId"`
	switch actor.Actor {
	case auth.ActorTypeUser:
	case auth.ActorTypeIdentity:
		column = `"actorIdentityId"`
	default:
		return nil
	}
	var membershipID uuid.UUID
	err := g.conn.Writer().QueryRow(ctx, `
		INSERT INTO memberships (scope, `+column+`, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId")
		VALUES ('resource', @actorId, @orgId, @projectId, @resourceType, @resourceId) RETURNING id`,
		pgx.NamedArgs{"actorId": actor.ActorID, "orgId": actor.OrgID, "projectId": projectID, "resourceType": g.resourceType, "resourceId": strings.ToLower(resourceID.String())}).Scan(&membershipID)
	if err != nil {
		return errutil.DatabaseErr("Failed to grant access").WithErrf("pkiResourceGrants.GrantCreatorFullAccess(resource=%s): %w", resourceID, err)
	}
	if _, err := g.conn.Writer().Exec(ctx, `INSERT INTO membership_roles (role, "membershipId") VALUES ('admin', @membershipId)`,
		pgx.NamedArgs{"membershipId": membershipID}); err != nil {
		return errutil.DatabaseErr("Failed to grant access").WithErrf("pkiResourceGrants.GrantCreatorFullAccess(resource=%s): %w", resourceID, err)
	}
	return nil
}

func (g pkiResourceGrants) DeleteAll(ctx context.Context, projectID string, resourceID uuid.UUID) error {
	_, err := g.conn.Writer().Exec(ctx, `
		DELETE FROM memberships WHERE scope = 'resource' AND "scopeProjectId" = @projectId
		  AND "scopeResourceType" = @resourceType AND "scopeResourceId" = @resourceId`,
		pgx.NamedArgs{"projectId": projectID, "resourceType": g.resourceType, "resourceId": strings.ToLower(resourceID.String())})
	if err != nil {
		return errutil.DatabaseErr("Failed to delete access").WithErrf("pkiResourceGrants.DeleteAll(resource=%s): %w", resourceID, err)
	}
	return nil
}
