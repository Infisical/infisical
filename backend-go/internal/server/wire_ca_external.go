package server

import (
	"context"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	extcahandler "github.com/infisical/api/internal/domain/certificates/externalca/handler"
	extcamodels "github.com/infisical/api/internal/domain/certificates/externalca/models"
	extcaservice "github.com/infisical/api/internal/domain/certificates/externalca/service"
	extcastore "github.com/infisical/api/internal/domain/certificates/externalca/store"
	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	appconnservice "github.com/infisical/api/internal/domain/platform/appconnection/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *extcahandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/externalca",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			licenses := func() *licenseservice.Service { return Resolve[*licenseservice.Service](w, licenseServiceName) }
			svc := extcaservice.New(ctx, w.Logger, &extcaservice.Deps{
				Store: extcastore.NewPostgres(pgtx.PoolConn(db)),
				Tx: pgtx.NewRunner(db, func(c pgtx.Conn) extcaservice.Stores {
					return extcaservice.Stores{CAs: extcastore.NewPostgres(c)}
				}),
				Permission:               externalCAPermission{w.Services.Platform.Permission},
				ResourcePermission:       caResourcePermission{db},
				Projects:                 caProjects{db},
				Plan:                     externalCAPlan{licenses},
				InternalCAs:              internalCACounter{db},
				Connections:              externalCAConnections{func() *appconnservice.Service { return Resolve[*appconnservice.Service](w, AppConnections) }},
				FIPS:                     w.Infra.Config.FipsEnabled,
				AllowInternalDNSResolver: w.Infra.Config.IsDevelopmentMode || w.Infra.Config.AllowInternalIPConnections,
			})
			handler = extcahandler.New(svc, certManagerActiveProject{db}, externalCAAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			for _, typ := range extcamodels.Types {
				w.Router.Route("/api/v1/cert-manager/ca/"+string(typ), handler.RegisterType(typ))
			}
			for _, typ := range []extcamodels.Type{extcamodels.TypeACME, extcamodels.TypeAzureADCS} {
				w.Router.Route("/api/v1/pki/ca/"+string(typ), handler.RegisterDeprecatedType(typ))
			}
			w.Router.Route("/api/v1/cert-manager/ca/quota", handler.RegisterQuota)
			w.Router.Route("/api/v1/cert-manager/ca", handler.RegisterGeneral(internalCAsNotPorted{}))
		},
	})
}

type externalCAPermission struct{ permission *permission.Service }

func (p externalCAPermission) ability(ctx context.Context, actor *auth.Identity, projectID string) (*gocasl.Ability, error) {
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

func caPermissionDenied(action string) error {
	return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubCertificateAuthorities).WithName("PermissionDenied")
}

func (p externalCAPermission) AssertCA(ctx context.Context, actor *auth.Identity, projectID string, action extcaservice.ProjectAction, name string) error {
	ability, err := p.ability(ctx, actor, projectID)
	if err != nil {
		return err
	}
	caAction := project.CaActionRead
	if action == extcaservice.ProjectActionCreate {
		caAction = project.CaActionCreate
	}
	if !gocasl.Can(ability, caAction, project.CertificateAuthoritySubject{Name: name}) {
		return caPermissionDenied(string(action))
	}
	return nil
}

func (p externalCAPermission) ReadableCAs(ctx context.Context, actor *auth.Identity, projectID string) (func(string) bool, error) {
	ability, err := p.ability(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if !gocasl.Can(ability, project.CaActionRead, project.CertificateAuthoritySubject{}) {
		return nil, caPermissionDenied("read")
	}
	return func(name string) bool {
		return gocasl.Can(ability, project.CaActionRead, project.CertificateAuthoritySubject{Name: name})
	}, nil
}

// caResourcePermission reads the actor's CA resource roles: an admin may do anything to the CA, an operator may
// edit it, and a project admin may do anything to any CA.
// TODO(port): pki-applications. Port the PKI resource permission service (group roles, temporary roles) and use it.
type caResourcePermission struct{ db pg.DB }

func (p caResourcePermission) Allows(ctx context.Context, actor *auth.Identity, projectID string, caID uuid.UUID, action extcaservice.ResourceAction) (bool, error) {
	actorColumn := `"actorUserId"`
	if actor.Actor == auth.ActorTypeIdentity {
		actorColumn = `"actorIdentityId"`
	}
	// Primary: the check guards a write.
	rows, err := p.db.Primary().Query(ctx, `
		SELECT mr.role FROM memberships m JOIN membership_roles mr ON mr."membershipId" = m.id
		WHERE m.`+actorColumn+` = @actorId AND m."isActive" = true AND m."scopeProjectId" = @projectId
			AND (
				(m.scope = 'resource' AND m."scopeResourceType" = 'certificate-authority' AND m."scopeResourceId" = @caId)
				OR (m.scope = 'project' AND mr.role = 'admin')
			)
			AND (mr."isTemporary" = false OR mr."temporaryAccessEndTime" > now())`,
		pgx.NamedArgs{"actorId": actor.ActorID, "projectId": projectID, "caId": caID.String()})
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load certificate authority access").WithErrf("caResourcePermission.Allows: %w", err)
	}
	roles, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load certificate authority access").WithErrf("caResourcePermission.Allows: %w", err)
	}
	for _, role := range roles {
		if role == "admin" || (role == "operator" && action == extcaservice.ResourceActionEdit) {
			return true, nil
		}
	}
	return false, nil
}

type caProjects struct{ db pg.DB }

func (p caProjects) ProjectOrg(ctx context.Context, projectID string) (*uuid.UUID, error) {
	var orgID uuid.UUID
	err := p.db.Replica().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).Scan(&orgID)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load the project").WithErrf("caProjects.ProjectOrg(%s): %w", projectID, err)
	}
	return &orgID, nil
}

type externalCAPlan struct {
	license func() *licenseservice.Service
}

func (p externalCAPlan) ForOrg(ctx context.Context, orgID uuid.UUID) (*licensemodels.Plan, error) {
	return p.license().GetPlan(ctx, orgID.String()), nil
}

func (p externalCAPlan) CountsAcrossInstance() bool {
	switch p.license().InstanceEntitlements().InstanceType() {
	case licensemodels.InstanceTypeEnterpriseOnPrem, licensemodels.InstanceTypeEnterpriseOnPremOffline:
		return true
	default:
		return false
	}
}

// internalCACounter counts internal CAs for the CA quota.
// TODO(port): ca-internal. Use the internal CA store once it is on the base branch.
type internalCACounter struct{ db pg.DB }

func (c internalCACounter) CountInternal(ctx context.Context, orgID *uuid.UUID) (int, error) {
	query := `SELECT count(*) FROM certificate_authorities ca
		JOIN internal_certificate_authorities ica ON ica."caId" = ca.id
		JOIN projects p ON p.id = ca."projectId" WHERE p."deleteAfter" IS NULL`
	args := pgx.NamedArgs{}
	if orgID != nil {
		query += ` AND p."orgId" IN (SELECT id FROM organizations WHERE id = @orgId OR "rootOrgId" = @orgId)`
		args["orgId"] = *orgID
	}
	var n int
	if err := c.db.Replica().QueryRow(ctx, query, args).Scan(&n); err != nil {
		return 0, errutil.DatabaseErr("Failed to count certificate authorities").WithErrf("internalCACounter: %w", err)
	}
	return n, nil
}

type externalCAConnections struct {
	svc func() *appconnservice.Service
}

func (c externalCAConnections) FindSummary(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*appconnmodels.Summary, error) {
	return c.svc().FindSummary(ctx, id, from)
}

func (c externalCAConnections) AssertConnect(ctx context.Context, actor *auth.Identity, id uuid.UUID, projectID string, provider appconnmodels.Provider) error {
	_, err := c.svc().ConnectForProject(ctx, actor, id, projectID, provider)
	return err
}

type externalCAAudit struct{ audit *auditlog.Service }

func (a externalCAAudit) Record(ctx context.Context, actor *auth.Identity, event extcahandler.AuditEvent) error {
	var ev auditlog.Event
	id := event.CAID.String()
	switch event.Type {
	case extcahandler.AuditList:
		ev.Type = auditlog.EventTypeGetCas
		ev.Metadata = auditlog.GetCAsEventMetadata{CAIDs: event.CAIDs}
	case extcahandler.AuditGet:
		ev.Type = auditlog.EventTypeGetCa
		ev.Metadata = auditlog.GetCaEventMetadata{CAID: id, Name: event.Name}
	case extcahandler.AuditCreate:
		ev.Type = auditlog.EventTypeCreateCa
		ev.Metadata = auditlog.CreateCaEventMetadata{CAID: id, Name: event.Name, HasDeleteProtection: &event.HasDeleteProtection}
	case extcahandler.AuditUpdate:
		ev.Type = auditlog.EventTypeUpdateCa
		ev.Metadata = auditlog.UpdateCaEventMetadata{CAID: id, Name: event.Name, Status: event.Status, HasDeleteProtection: &event.HasDeleteProtection}
	case extcahandler.AuditDelete:
		ev.Type = auditlog.EventTypeDeleteCa
		ev.Metadata = auditlog.DeleteCaEventMetadata{CAID: id, Name: event.Name}
	default:
		return errutil.InternalServer("Failed to record the audit log").WithErrf("externalCAAudit.Record: unknown event %q", event.Type)
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: ev, ProjectID: event.ProjectID})
}

// internalCAsNotPorted stands in for the internal CA listing until ca-internal provides it.
// TODO(port): ca-internal. Render internal CAs from the certauthority service.
type internalCAsNotPorted struct{}

func (internalCAsNotPorted) ListInternal(context.Context, *auth.Identity, string) ([]extcahandler.InternalCA, error) {
	return nil, errutil.NotImplemented("Listing certificate authorities of every type is not supported yet. List them per type under /api/v1/cert-manager/ca/<type>.")
}
