package server

import (
	"context"
	"encoding/json"
	"log/slog"

	iachandler "github.com/infisical/api/internal/domain/iac/iacmanagement/handler"
	iacmodels "github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	iacservice "github.com/infisical/api/internal/domain/iac/iacmanagement/service"
	iacstore "github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	projectservice "github.com/infisical/api/internal/domain/platform/projects/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const ProvidedIacManagement = "iac/iacmanagement"

func init() {
	var handler *iachandler.Handler
	RegisterDomain(Domain{
		Name: ProvidedIacManagement,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := iacservice.New(ctx, w.Logger, &iacservice.Deps{
				Stores:       iacstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx:           pgtx.NewRunner(w.Infra.DB, iacstore.NewPostgres),
				Permission:   iacPermission{w},
				Gateways:     iacGateways{w: w, org: identityAuthTemplatePermissions{permission: w.Services.Platform.Permission}},
				Reporter:     iacRunReporter{w},
				Ciphers:      iacCiphers{w},
				Repositories: iacRepositoryAccess{},
			})
			Provide(w, ProvidedIacManagement, svc)
			handler = iachandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/iac/projects", handler.RegisterProjects)
			w.Router.Route("/api/v1/iac/executor", iachandler.RegisterExecutor)
			w.Router.Route("/api/v1/iac/webhooks", iachandler.RegisterWebhooks)
		},
	})
}

// TODO(port): app-connections: needs the GitHub IaC app connection client (installation token for a repository).
type iacRepositoryAccess struct{}

func (iacRepositoryAccess) AssertBranchReadable(context.Context, *auth.Identity, string, iacmodels.VcsSettings) error {
	return errutil.NotImplemented("Connecting a repository is not available on this server yet")
}

type iacCiphers struct{ w *Wiring }

func (c iacCiphers) ProjectCipher(ctx context.Context, projectID string) (iacservice.Cipher, error) {
	return Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
}

type iacPermission struct{ w *Wiring }

// IacPermission refuses in the order getProjectPermission does: a missing project, another organization's project,
// then a project of another type, then an actor who is not a member.
func (p iacPermission) IacPermission(ctx context.Context, actor *auth.Identity, projectID string) (iacservice.ProjectPermission, error) {
	project, err := Resolve[*projectservice.Service](p.w, ProvidedProjects).FindProject(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if project == nil {
		return nil, errutil.NotFound("Project with %s not found", projectID)
	}
	if project.OrgID() != actor.OrgID {
		return nil, errutil.Forbidden("This project does not belong to your selected organization.")
	}
	if project.Type() != projectmodels.TypeIacManagement {
		return nil, errutil.BadRequest("The project is of type %s. Operations of type %s are not allowed.",
			project.Type(), projectmodels.TypeIacManagement)
	}
	_, ability, err := Resolve[*pmservice.Service](p.w, ProvidedProjectManagement).ProjectAbility(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return iacProjectPermission{ability: ability, orgID: project.OrgID().String()}, nil
}

type iacProjectPermission struct {
	ability *casl.Ability
	orgID   string
}

func (p iacProjectPermission) Assert(action, subject string) error {
	return p.ability.Assert(action, subject, nil)
}

func (p iacProjectPermission) Can(action, subject string) bool {
	return p.ability.Can(action, subject, nil)
}

func (p iacProjectPermission) OrgID() string { return p.orgID }

type iacGateways struct {
	w   *Wiring
	org identityAuthTemplatePermissions
}

func (g iacGateways) AssertCanAttachGateway(ctx context.Context, actor *auth.Identity) error {
	return g.org.AssertAttachGateway(ctx, actor, actor.OrgID.String())
}

func (g iacGateways) FindGateway(ctx context.Context, gatewayID, orgID string) (*iacservice.Gateway, error) {
	gateway, err := Resolve[*gatewayservice.ReadService](g.w, gatewayReadServiceName).FindGateway(ctx, gatewayID, orgID)
	if err != nil || gateway == nil {
		return nil, err
	}
	record := gateway.Record()
	var capabilities struct {
		IacRuns bool `json:"iacRuns"`
	}
	if len(record.Capabilities) > 0 {
		if err := json.Unmarshal(record.Capabilities, &capabilities); err != nil {
			capabilities.IacRuns = false
		}
	}
	return &iacservice.Gateway{Name: record.Name, RunsIac: capabilities.IacRuns}, nil
}

func (g iacGateways) AssertIndividualGatewayAllowed(ctx context.Context, orgID, gatewayID, previousGatewayID string) error {
	return Resolve[*gatewayservice.AttachService](g.w, GatewayAttachServiceName).AssertIndividualGatewayAllowed(ctx, orgID, gatewayID, previousGatewayID, "")
}

func (g iacGateways) AssertPoolAttachable(ctx context.Context, actor *auth.Identity, poolID, orgID string) error {
	return Resolve[*gatewayservice.AttachService](g.w, GatewayAttachServiceName).ResolveAttachableGatewayFromPool(ctx, actor, poolID, orgID)
}

// TODO(port): iac - commit statuses and pull request comments on GitHub (reportRun in iac-integrations-service.ts)
// are not ported. TS logs and swallows a failed report, so a run that is not reported ends the same way for the caller.
type iacRunReporter struct{ w *Wiring }

func (r iacRunReporter) ReportRun(ctx context.Context, run *iacmodels.Run) {
	record := run.Record()
	if record.Trigger == iacmodels.RunTriggerManual {
		return
	}
	r.w.Logger.WarnContext(ctx, "iac: could not report the run to the repository: GitHub reporting is not ported", slog.String("runId", record.ID))
}
