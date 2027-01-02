package server

import (
	"context"
	"net"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/emaildomain/handler"
	"github.com/infisical/api/internal/domain/platform/emaildomain/service"
	"github.com/infisical/api/internal/domain/platform/emaildomain/store"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenses "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	organizations "github.com/infisical/api/internal/domain/platform/organizations/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetry "github.com/infisical/api/internal/domain/platform/telemetry/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const emailDomainServiceName = "platform/emaildomain"

func init() {
	var h *handler.Handler
	RegisterDomain(Domain{
		Name: emailDomainServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			a := emailDomainDependencies{w: w}
			svc := service.New(ctx, w.Logger, &service.Deps{
				Store: store.NewPostgres(pgtx.PoolConn(w.Infra.DB)), Tx: pgtx.NewRunner(w.Infra.DB, store.NewPostgres),
				DNS: net.DefaultResolver, Permissions: a, Plans: a, Organizations: a, Memberships: a, IsCloud: w.Infra.Config.IsCloud,
			})
			Provide(w, emailDomainServiceName, svc)
			h = handler.New(svc, w.Services.Platform.AuditLog, a, httpx.NewErrorWriter(w.Logger).Write)
			return nil
		},
		Mount: func(w *Wiring) {
			h.Register(w.Router)
			h.RegisterAdmin(w.Router)
		},
	})
}

type emailDomainDependencies struct{ w *Wiring }

func (a emailDomainDependencies) AssertEmailDomains(ctx context.Context, actor *auth.Identity, action string) error {
	p, err := Resolve[*orgpermission.Service](a.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	if err != nil {
		return err
	}
	return p.Assert(action, orgpermission.SubjectEmailDomains, nil)
}
func (a emailDomainDependencies) GetPlan(ctx context.Context, org string) *license.Plan {
	return Resolve[*licenses.Service](a.w, licenseServiceName).GetPlan(ctx, org)
}
func (a emailDomainDependencies) GetResourceLimits(ctx context.Context, org string) license.ResourceLimits {
	return Resolve[*licenses.Service](a.w, licenseServiceName).GetResourceLimits(ctx, org)
}
func (a emailDomainDependencies) InstancePlan() *license.Plan {
	return Resolve[*licenses.Service](a.w, licenseServiceName).InstanceEntitlements().Plan()
}
func (a emailDomainDependencies) Exists(ctx context.Context, id uuid.UUID) (bool, error) {
	org, err := Resolve[*organizations.Service](a.w, OrganizationsServiceName).FindAnyOrganization(ctx, id)
	return org != nil, err
}

// TODO(port): access-control. Use the user organization membership directory when it is available.
func (a emailDomainDependencies) ListUserOrgIDs(ctx context.Context, id uuid.UUID) ([]uuid.UUID, error) {
	rows, err := a.w.Infra.DB.Replica().Query(ctx, `SELECT "scopeOrgId" FROM memberships WHERE scope='organization' AND "actorUserId"=@id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list user org memberships").WithName("List user org memberships").WithErr(err)
	}
	orgs, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list user org memberships").WithName("List user org memberships").WithErr(err)
	}
	return orgs, nil
}
func (a emailDomainDependencies) RecordEmailDomain(ctx context.Context, actor *auth.Identity, event audit.EventType, id, domain string) {
	var name telemetrymodels.Event
	switch event {
	case audit.EventTypeCreateEmailDomain:
		name = telemetrymodels.EventEmailDomainCreated
	case audit.EventTypeVerifyEmailDomain:
		name = telemetrymodels.EventEmailDomainVerified
	case audit.EventTypeDeleteEmailDomain:
		name = telemetrymodels.EventEmailDomainDeleted
	default:
		return
	}
	Resolve[*telemetry.Service](a.w, telemetryServiceName).Record(ctx, telemetry.Event{
		Name: name, DistinctID: telemetry.DistinctID(actor), OrganizationID: actor.OrgID.String(),
		Properties: map[string]any{"emailDomainId": id, "domain": domain},
	})
}
