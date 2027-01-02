package server

import (
	"context"
	"errors"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	hsmhandler "github.com/infisical/api/internal/domain/certificates/hsmconnector/handler"
	hsmmodels "github.com/infisical/api/internal/domain/certificates/hsmconnector/models"
	hsmservice "github.com/infisical/api/internal/domain/certificates/hsmconnector/service"
	hsmstore "github.com/infisical/api/internal/domain/certificates/hsmconnector/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	"github.com/infisical/api/internal/ee/services/license"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *hsmhandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/hsmconnector",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			svc := hsmservice.New(ctx, w.Logger, &hsmservice.Deps{
				Store: hsmstore.NewPostgres(pgtx.PoolConn(db)),
				Tx: pgtx.NewRunner(db, func(c pgtx.Conn) hsmservice.Stores {
					return hsmservice.Stores{Connectors: hsmstore.NewPostgres(c)}
				}),
				Permission:  hsmPermission{w.Services.Platform.Permission},
				Plan:        hsmPlan{w.Infra.License},
				Gateways:    hsmGateways{db, w},
				Hsm:         hsmGatewayDispatch{},
				Credentials: hsmCredentialVault{w},
			})
			Provide(w, "certificates/hsmconnector", svc)
			handler = hsmhandler.New(svc, certManagerActiveProject{db}, hsmAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager/hsm-connectors", handler.Register)
		},
	})
}

type hsmPermission struct{ permission *permission.Service }

func (p hsmPermission) ability(ctx context.Context, actor *auth.Identity, projectID string) (*gocasl.Ability, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return nil, err
	}
	return result.Permission.Ability, nil
}

func (p hsmPermission) AssertConnectors(ctx context.Context, actor *auth.Identity, projectID string, action hsmservice.Action) error {
	ability, err := p.ability(ctx, actor, projectID)
	if err != nil {
		return err
	}
	if !gocasl.Can(ability, gocasl.DefineAction[project.HsmConnectorSubject](string(action)), project.HsmConnectorSubject{}) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubHsmConnectors).WithName("PermissionDenied")
	}
	return nil
}

func (p hsmPermission) AssertReadCertificates(ctx context.Context, actor *auth.Identity, projectID string) error {
	ability, err := p.ability(ctx, actor, projectID)
	if err != nil {
		return err
	}
	if !gocasl.Can(ability, project.CertActionRead, project.CertificateSubject{}) {
		return errutil.Forbidden("You are not allowed to read on %s", project.SubCertificates).WithName("PermissionDenied")
	}
	return nil
}

func (p hsmPermission) CanReadCertificateAuthorities(ctx context.Context, actor *auth.Identity, projectID string) (bool, error) {
	ability, err := p.ability(ctx, actor, projectID)
	if err != nil {
		return false, err
	}
	return gocasl.Can(ability, project.CaActionRead, project.CertificateAuthoritySubject{}), nil
}

type hsmPlan struct{ license *license.Service }

func (p hsmPlan) HasHsm(ctx context.Context, orgID uuid.UUID) (bool, error) {
	plan, err := p.license.GetPlan(ctx, orgID.String())
	if err != nil {
		return false, err
	}
	return plan.HSM, nil
}

// hsmGateways reads gateway ownership from the gateway tables.
type hsmGateways struct {
	db pg.DB
	w  *Wiring
}

func (g hsmGateways) owner(ctx context.Context, query string, id uuid.UUID) (*uuid.UUID, error) {
	var orgID uuid.UUID
	err := g.db.Replica().QueryRow(ctx, query, pgx.NamedArgs{"id": id}).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // an absent gateway has no owner
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load the gateway").WithErrf("hsmGateways.owner(%s): %w", id, err)
	}
	return &orgID, nil
}

func (g hsmGateways) GatewayOrg(ctx context.Context, gatewayID uuid.UUID) (*uuid.UUID, error) {
	return g.owner(ctx, `SELECT "orgId" FROM gateways_v2 WHERE id = @id`, gatewayID)
}

func (g hsmGateways) PoolOrg(ctx context.Context, poolID uuid.UUID) (*uuid.UUID, error) {
	return g.owner(ctx, `SELECT "orgId" FROM gateway_pools WHERE id = @id`, poolID)
}

func (g hsmGateways) AssertIndividualGatewayAllowed(ctx context.Context, orgID, gatewayID uuid.UUID, previousGatewayID *uuid.UUID) error {
	previous := ""
	if previousGatewayID != nil {
		previous = previousGatewayID.String()
	}
	return Resolve[*gatewayservice.AttachService](g.w, GatewayAttachServiceName).AssertIndividualGatewayAllowed(ctx, orgID.String(), gatewayID.String(), previous, "")
}

func hsmNotImplemented(what string) error {
	return errutil.InternalServer("%s is not implemented in the Go backend yet", what).WithStatus(501).WithName("NotImplemented")
}

// hsmGatewayDispatch is where PKCS#11 requests go out through a gateway.
// TODO(port): gateway. The gateway domain has no Go port, so nothing can reach an HSM yet.
type hsmGatewayDispatch struct{}

func (hsmGatewayDispatch) TestRoundTrip(context.Context, hsmservice.Route, hsmmodels.Credentials) (*hsmmodels.TestResult, error) {
	return nil, hsmNotImplemented("Testing an HSM Connector through a gateway")
}

func (hsmGatewayDispatch) FindKeys(context.Context, hsmservice.Route, hsmmodels.Credentials, hsmmodels.KeyLabel) ([]hsmmodels.Key, error) {
	return nil, hsmNotImplemented("Looking up HSM keys through a gateway")
}

// hsmCredentialVault seals credentials with the project's secret-manager data key. It resolves the KMS
// service per call because services other domains provide are not available while this domain is built.
type hsmCredentialVault struct{ w *Wiring }

func (v hsmCredentialVault) Seal(ctx context.Context, projectID string, plaintext []byte) ([]byte, error) {
	cipher, err := Resolve[*kmsservice.DataKeys](v.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return cipher.Encrypt(plaintext)
}

func (v hsmCredentialVault) Open(ctx context.Context, projectID string, sealed []byte) ([]byte, error) {
	cipher, err := Resolve[*kmsservice.DataKeys](v.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return cipher.Decrypt(sealed)
}

// certManagerActiveProject ports inject-cert-manager-project-id.ts and cert-manager-project-resolver.ts.
// TODO(port): cert-manager-instance. Replace with that unit's resolver once it is ported.
type certManagerActiveProject struct{ db pg.DB }

func (r certManagerActiveProject) isCertManagerProject(ctx context.Context, projectID string, orgID uuid.UUID) (bool, error) {
	if _, err := uuid.Parse(projectID); err != nil {
		return false, nil
	}
	var found bool
	err := r.db.Replica().QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM projects WHERE id = @id AND "orgId" = @orgId AND type = 'cert-manager')`,
		pgx.NamedArgs{"id": projectID, "orgId": orgID}).Scan(&found)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load the project").WithErrf("certManagerActiveProject(%s): %w", projectID, err)
	}
	return found, nil
}

func (r certManagerActiveProject) Resolve(ctx context.Context, actor *auth.Identity, explicitProjectID, cookieProjectID string) (string, error) {
	if explicitProjectID != "" {
		valid, err := r.isCertManagerProject(ctx, explicitProjectID, actor.OrgID)
		if err != nil {
			return "", err
		}
		if !valid {
			return "", errutil.BadRequest("Invalid Certificate Manager project.")
		}
		return explicitProjectID, nil
	}
	if cookieProjectID != "" {
		valid, err := r.isCertManagerProject(ctx, cookieProjectID, actor.OrgID)
		if err != nil {
			return "", err
		}
		if valid {
			return cookieProjectID, nil
		}
	}

	rows, err := r.db.Replica().Query(ctx,
		`SELECT id FROM projects WHERE "orgId" = @orgId AND type = 'cert-manager'`, pgx.NamedArgs{"orgId": actor.OrgID})
	if err != nil {
		return "", errutil.DatabaseErr("Failed to load the project").WithErrf("certManagerActiveProject.Resolve: %w", err)
	}
	projects, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return "", errutil.DatabaseErr("Failed to load the project").WithErrf("certManagerActiveProject.Resolve: %w", err)
	}
	switch len(projects) {
	case 0:
		return "", errutil.BadRequest("Certificate Manager has not been set up for this organization. Contact your administrator.")
	case 1:
		return projects[0], nil
	}
	var defaultProject *string
	err = r.db.Replica().QueryRow(ctx,
		`SELECT "defaultCertManagerProjectId" FROM organizations WHERE id = @orgId`, pgx.NamedArgs{"orgId": actor.OrgID}).Scan(&defaultProject)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.BadRequest("Organization not found.")
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to load the organization").WithErrf("certManagerActiveProject.Resolve: %w", err)
	}
	if defaultProject == nil {
		return "", nil
	}
	return *defaultProject, nil
}

type hsmAudit struct{ audit *auditlog.Service }

func optionalID(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}

func (a hsmAudit) Record(ctx context.Context, actor *auth.Identity, event hsmhandler.AuditEvent) error {
	var ev auditlog.Event
	id := event.ConnectorID.String()
	switch event.Type {
	case hsmhandler.AuditCreate:
		ev.Type = auditlog.EventTypeCreateHsmConnector
		ev.Metadata = auditlog.CreateHsmConnectorEventMetadata{
			ConnectorID: id, Name: event.Name, GatewayID: optionalID(event.GatewayID), GatewayPoolID: optionalID(event.GatewayPoolID),
		}
	case hsmhandler.AuditUpdate:
		ev.Type = auditlog.EventTypeUpdateHsmConnector
		ev.Metadata = auditlog.UpdateHsmConnectorEventMetadata{ConnectorID: id, Name: event.Name, FieldsUpdated: event.FieldsUpdated}
	case hsmhandler.AuditDelete:
		ev.Type = auditlog.EventTypeDeleteHsmConnector
		ev.Metadata = auditlog.DeleteHsmConnectorEventMetadata{ConnectorID: id, Name: event.Name}
	case hsmhandler.AuditTest:
		ev.Type = auditlog.EventTypeTestHsmConnector
		ev.Metadata = auditlog.TestHsmConnectorEventMetadata{ConnectorID: id, Name: event.Name, Ok: event.TestOK, MemberCount: event.MemberCount}
	default:
		return errutil.InternalServer("Failed to record the audit log").WithErrf("hsmAudit.Record: unknown event %q", event.Type)
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: ev, ProjectID: event.ProjectID})
}
