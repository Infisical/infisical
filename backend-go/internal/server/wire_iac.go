package server

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	iacgithub "github.com/infisical/api/internal/domain/iac/iacmanagement/github"
	iachandler "github.com/infisical/api/internal/domain/iac/iacmanagement/handler"
	iacmodels "github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	iacservice "github.com/infisical/api/internal/domain/iac/iacmanagement/service"
	iacstore "github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	githubprovider "github.com/infisical/api/internal/domain/platform/appconnection/providers/github"
	appconnregistry "github.com/infisical/api/internal/domain/platform/appconnection/registry"
	appconnservice "github.com/infisical/api/internal/domain/platform/appconnection/service"
	gatewaymodels "github.com/infisical/api/internal/domain/platform/gateway/models"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	instanceconfigservice "github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	projectservice "github.com/infisical/api/internal/domain/platform/projects/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const ProvidedIacManagement = "iac/iacmanagement"

func init() {
	var handler *iachandler.Handler
	RegisterDomain(Domain{
		Name: ProvidedIacManagement,
		Build: func(ctx context.Context, w *Wiring) error {
			githubClient := HostEgressPolicy(w.Infra.Config, false).HTTPClient(30 * time.Second)
			githubClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
			apps := iacGitHubApps{w: w, http: githubClient}
			svc := iacservice.New(ctx, w.Logger, &iacservice.Deps{
				Stores:       iacstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx:           pgtx.NewRunner(w.Infra.DB, iacstore.NewPostgres),
				Permission:   iacPermission{w},
				Gateways:     iacGateways{w: w, org: identityAuthTemplatePermissions{permission: w.Services.Platform.Permission}},
				Ciphers:      iacCiphers{w},
				Repositories: iacRepositoryAccess{w: w, apps: apps},
				GitHub:       apps,
				Executors:    iacExecutorGateways{w: w, org: identityAuthTemplatePermissions{permission: w.Services.Platform.Permission}},
				SiteURL:      w.Infra.Config.SiteURL,
			})
			Provide(w, ProvidedIacManagement, svc)
			handler = iachandler.New(svc, w.Services.Platform.AuditLog, httpx.NewErrorWriter(w.Logger).Write)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/iac/projects", handler.RegisterProjects)
			w.Router.Route("/api/v1/iac/executor", handler.RegisterExecutor)
			w.Router.Route("/api/v1/iac/webhooks", handler.RegisterWebhooks)
			job := cron.Job{
				Name:       cron.JobIacLeaseExpiry,
				Pattern:    "* * * * *",
				RunHashTTL: time.Hour,
				Disabled:   w.Infra.Config.IsSecondaryInstance,
				Handler:    Resolve[*iacservice.Service](w, ProvidedIacManagement).EndExpiredLeases,
			}
			if err := Resolve[*cron.Manager](w, ProvidedCron).Register(job); err != nil {
				panic("server: registering cron " + job.Name + ": " + err.Error())
			}
		},
	})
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

type iacGitHubApps struct {
	w    *Wiring
	http *http.Client
}

func (a iacGitHubApps) reveal(ctx context.Context, appConnectionID string, from pgtx.ReadFrom) (*appconnmodels.Revealed, error) {
	id, err := uuid.Parse(appConnectionID)
	if err != nil {
		return nil, nil //nolint:nilnil // a malformed id names no connection
	}
	revealed, err := Resolve[*appconnservice.Service](a.w, AppConnections).Reveal(ctx, id, from)
	if err != nil || revealed == nil || revealed.App != appconnmodels.ProviderGitHubIac {
		return nil, err
	}
	return revealed, nil
}

func (a iacGitHubApps) Client(ctx context.Context, appConnectionID string) (iacservice.RepositoryClient, string, error) {
	revealed, err := a.reveal(ctx, appConnectionID, pgtx.Replica)
	if err != nil || revealed == nil {
		return nil, "", err
	}
	return a.clientFor(revealed), revealed.OrgID.String(), nil
}

func (a iacGitHubApps) clientFor(revealed *appconnmodels.Revealed) *iacgithub.Client {
	return iacgithub.New(a.http, &iacInstallationTokens{w: a.w, revealed: revealed})
}

func (a iacGitHubApps) InstallationID(ctx context.Context, appConnectionID string, fromPrimary bool) (string, error) {
	from := pgtx.Replica
	if fromPrimary {
		from = pgtx.Primary
	}
	revealed, err := a.reveal(ctx, appConnectionID, from)
	if err != nil || revealed == nil {
		return "", err
	}
	return revealed.Credentials.String("installationId"), nil
}

func (a iacGitHubApps) WebhookSecret(ctx context.Context) (string, error) {
	env, err := Resolve[*instanceconfigservice.Service](a.w, InstanceConfigServiceName).GetOverridableEnv(ctx)
	if err != nil {
		return "", err
	}
	return env.Get("INF_APP_CONNECTION_GITHUB_IAC_APP_WEBHOOK_SECRET"), nil
}

// iacInstallationTokens issues the connection's installation token through the app connection's GitHub session.
type iacInstallationTokens struct {
	w        *Wiring
	revealed *appconnmodels.Revealed
}

func (t *iacInstallationTokens) RepositoryToken(ctx context.Context, _ string) (string, error) {
	providers := Resolve[*appconnregistry.Deps](t.w, AppConnectionProviders)
	_, token, err := githubprovider.AppSession(ctx, providers, appconnmodels.ProviderGitHubIac, t.revealed)
	return token, err
}

// iacRepositoryAccess checks, before the settings are saved, that the app connection may be used in the project and
// that its installation can read the branch.
type iacRepositoryAccess struct {
	w    *Wiring
	apps iacGitHubApps
}

func (r iacRepositoryAccess) AssertBranchReadable(ctx context.Context, actor *auth.Identity, projectID string, settings iacmodels.VcsSettings) error {
	id, err := uuid.Parse(settings.AppConnectionID)
	if err != nil {
		return errutil.NotFound("App Connection with ID %s not found", settings.AppConnectionID)
	}
	revealed, err := Resolve[*appconnservice.Service](r.w, AppConnections).ConnectForProject(ctx, actor, id, projectID, appconnmodels.ProviderGitHubIac)
	if err != nil {
		return err
	}
	_, err = r.apps.clientFor(revealed).BranchHead(ctx, settings.Repository, settings.Branch)
	return err
}

type iacExecutorGateways struct {
	w   *Wiring
	org identityAuthTemplatePermissions
}

func (g iacExecutorGateways) AssertCanRunGateways(ctx context.Context, actor *auth.Identity) error {
	return g.org.assert(ctx, actor, actor.OrgID.String(), orgSubjectGateway, "create-gateways")
}

func (g iacExecutorGateways) GatewayIDOf(ctx context.Context, actor *auth.Identity) (string, error) {
	gateways := Resolve[*gatewayservice.ReadService](g.w, gatewayReadServiceName)
	var gateway *gatewaymodels.Gateway
	var err error
	switch actor.Actor {
	case auth.ActorTypeGateway:
		gateway, err = gateways.FindGateway(ctx, actor.ActorID.String(), actor.OrgID.String())
	case auth.ActorTypeIdentity:
		gateway, err = gateways.FindGatewayByIdentity(ctx, actor.ActorID.String(), actor.OrgID.String())
	}
	if err != nil || gateway == nil {
		return "", err
	}
	return gateway.Record().ID, nil
}

func (g iacExecutorGateways) PoolIDsForGateway(ctx context.Context, gatewayID string) ([]string, error) {
	return Resolve[*gatewayservice.ReadService](g.w, gatewayReadServiceName).ListPoolIDsForGateway(ctx, gatewayID)
}
