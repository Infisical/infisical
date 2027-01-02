package server

import (
	"context"
	"encoding/json"
	"errors"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"

	appconnhandler "github.com/infisical/api/internal/domain/platform/appconnection/handler"
	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/providers/rotationazure"
	appconnregistry "github.com/infisical/api/internal/domain/platform/appconnection/registry"
	appconnservice "github.com/infisical/api/internal/domain/platform/appconnection/service"
	appconnstore "github.com/infisical/api/internal/domain/platform/appconnection/store"
	notificationsmodels "github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	notificationsservice "github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"github.com/infisical/api/internal/ee/services/license"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/services/kms"
)

// AppConnections is the name other domains resolve the app connection service by:
// Resolve[*appconnservice.Service](w, AppConnections).
const AppConnections = "platform/appconnection"

const GitHubAppCredentials = "platform/githubappcredentials"

// AppConnectionProviders is the name other domains resolve the provider dependencies by, to open a provider session
// with a revealed connection: Resolve[*appconnregistry.Deps](w, AppConnectionProviders).
const AppConnectionProviders = "platform/appconnectionproviders"

func init() {
	var handler *appconnhandler.Handler
	var gitHubHandler *appconnhandler.GitHubAppsHandler
	RegisterDomain(Domain{
		Name: AppConnections,
		Build: func(ctx context.Context, w *Wiring) error {
			policy := HostEgressPolicy(w.Infra.Config, false)
			providerClient := policy.HTTPClient(30 * time.Second)
			providerClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
			instanceEnv := &appConnectionInstanceEnv{db: w.Infra.DB, rootKey: lazyRootKeyCipher{w}, logger: w.Logger}
			providers := &appconnregistry.Deps{
				Egress:     policy,
				HTTPClient: providerClient,
				Env:        instanceEnv.AppConnectionEnv,
				SiteURL:    w.Infra.Config.SiteURL,
				Cloud:      w.Infra.Config.IsCloud,
				LocalUniversalAuthClientIDExists: func(ctx context.Context, clientID string) (bool, error) {
					var exists bool
					err := pgtx.PoolConn(w.Infra.DB).Reader(pgtx.Primary).QueryRow(ctx,
						`SELECT EXISTS (SELECT 1 FROM identity_universal_auths WHERE "clientId" = $1)`, clientID).Scan(&exists)
					return exists, err
				},
			}
			conn := pgtx.PoolConn(w.Infra.DB)
			appStore := appconnstore.NewGitHubAppPostgres(conn)
			connectionStore := appconnstore.NewPostgres(conn)
			cipher := appConnectionCipher{w.Services.Platform.KMS}
			appPermission := appConnectionPermission{w.Services.Platform.Permission}
			plan := appConnectionPlan{license: w.Infra.License, limits: func() *licenseservice.Service { return Resolve[*licenseservice.Service](w, licenseServiceName) }}
			gitHubCreds := appconnservice.NewGitHubAppCredentialsService(appStore, cipher, instanceEnv.GitHubAppEnv)
			radarCreds := gitHubCreds.RadarCredentials()
			providers.ResolveGitHubApp = func(ctx context.Context, provider appconnmodels.Provider, id *uuid.UUID, orgID uuid.UUID, projectID string) (*appconnregistry.GitHubAppCredentials, error) {
				if provider == appconnmodels.ProviderGitHubRadar {
					return radarCreds.ResolveCredentials(ctx, appconnservice.ResolveGitHubApp{})
				}
				return gitHubCreds.ResolveCredentials(ctx, appconnservice.ResolveGitHubApp{ID: id, OrgID: orgID, ProjectID: &projectID})
			}
			svc := appconnservice.New(ctx, w.Logger, &appconnservice.Deps{
				Store:     connectionStore,
				Rotations: appconnstore.NewRotationPostgres(pgtx.PoolConn(w.Infra.DB)),
				Rotation: appconnservice.RotationDeps{
					Queue: w.Infra.Queue,
					Providers: map[appconnmodels.RotationStrategy]appconnregistry.RotationProviderFactory{
						appconnmodels.RotationStrategyAzureClientSecret: rotationazure.New(providerClient),
					},
					Locker: appConnectionRotationLock{w.Infra.KeyStore},
					Failures: appconnservice.RotationFailureDeps{
						Recipients: rotationFailureRecipients{w.Infra.DB}, Mailer: lazyMailer{w}, Notifications: rotationUserNotifier{w},
						SiteURL: w.Infra.Config.SiteURL,
					},
					Timing: appconnmodels.RotationTiming{Development: w.Infra.Config.IsRotationDevelopmentMode, Test: w.Infra.Config.IsTestMode},
				},
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) appconnservice.Stores {
					return appconnservice.Stores{Connections: appconnstore.NewPostgres(c), Usage: appconnstore.NewUsagePostgres(c), Rotations: appconnstore.NewRotationPostgres(c)}
				}),
				Permission: appPermission,
				Projects:   appConnectionProjects{w.Infra.DB},
				Cipher:     cipher,
				Plan:       plan,
				Gateways:   appConnectionGateways{w},
				GitHubApps: gitHubCreds,
				JobSlots:   appConnectionJobSlots{w.Infra.KeyStore},
				Telemetry:  appConnectionTelemetry{w: w},
				Catalog:    appConnectionCatalog,
				Providers:  providers,
			})
			Provide(w, AppConnections, svc)
			Provide(w, GitHubAppCredentials, gitHubCreds)
			Provide(w, AppConnectionProviders, providers)
			gitHubApps := appconnservice.NewGitHubAppsService(w.Logger, &appconnservice.GitHubAppsDeps{
				Permission: appPermission, Plan: plan, Cipher: cipher, Gateways: appConnectionGateways{w},
				Stores: appconnservice.GitHubAppStores{Apps: appStore, Counts: connectionStore},
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) appconnservice.GitHubAppStores {
					return appconnservice.GitHubAppStores{Apps: appconnstore.NewGitHubAppPostgres(c), Counts: appconnstore.NewPostgres(c)}
				}),
				Credentials: gitHubCreds, Signer: appconnregistry.NewGitHubManifestSigner(w.Infra.Config.AuthSecret),
				Actors: gitHubManifestActors{w.Infra.DB}, Claims: appconnstore.NewGitHubManifestClaimCache(w.Infra.KeyStore),
				Client:  appconnregistry.NewGitHubAppClient(providerClient, w.Infra.Config.IsCloud),
				SiteURL: w.Infra.Config.SiteURL, Cloud: w.Infra.Config.IsCloud,
			})
			gitHubHandler = appconnhandler.NewGitHubAppsHandler(gitHubApps, w.Services.Platform.AuditLog)
			handler = appconnhandler.New(svc, w.Services.Platform.AuditLog, &appconnregistry.RouteDeps{
				Deps: providers, Logger: w.Logger, Connect: svc.Connect,
				SaveRefreshedCredentials: svc.SaveRefreshedCredentials,
			})
			if err := w.Infra.Queue.StartWorker(queue.QueueAppConnectionCredentialRotationRotate, svc.HandleRotationJob, queue.WorkerOptions{}); err != nil {
				return err
			}
			if err := w.Infra.Queue.StartWorker(queue.QueueAppConnectionCredentialRotation, svc.HandleRotationScheduleJob, queue.WorkerOptions{}); err != nil {
				return err
			}
			return nil
		},
		Mount: func(w *Wiring) {
			pattern := "0 0 * * *"
			if w.Infra.Config.IsRotationDevelopmentMode {
				pattern = "* * * * *"
			}
			job := cron.Job{
				Name: cron.JobAppConnectionCredentialRotationQueueRotations, Pattern: pattern, RunHashTTL: 72 * time.Hour,
				Handler: func(ctx context.Context) error {
					return w.Infra.Queue.Enqueue(ctx, queue.QueueAppConnectionCredentialRotation,
						queue.JobAppConnectionCredentialRotationQueueRotations, nil,
						queue.JobOptions{JobID: cron.JobAppConnectionCredentialRotationQueueRotations})
				},
			}
			if err := Resolve[*cron.Manager](w, ProvidedCron).Register(job); err != nil {
				panic("server: registering cron " + job.Name + ": " + err.Error())
			}
			w.Router.Route("/api/v1/app-connections", handler.Register)
			gitHubHandler.Register(w.Router)
		},
	})
}

type appConnectionRotationLock struct{ keys keystore.KeyStore }

func (l appConnectionRotationLock) LockRotation(ctx context.Context, id uuid.UUID) (func(context.Context) error, error) {
	lock, err := l.keys.AcquireLock(ctx, []string{"credential-rotation-lock-" + id.String()}, time.Minute, nil)
	if err != nil {
		return nil, err
	}
	return lock.Release, nil
}

// TODO(port): memberships-groups: read the admins through the memberships service once it is ported.
type rotationFailureRecipients struct{ db pg.DB }

func (r rotationFailureRecipients) FindRotationFailureRecipients(ctx context.Context, orgID uuid.UUID, projectID string) (*appconnservice.RotationFailureRecipients, error) {
	recipients := &appconnservice.RotationFailureRecipients{}
	scopeFilter := `m."scopeOrgId" = @orgId AND m.scope = 'organization'`
	if projectID != "" {
		scopeFilter = `m."scopeProjectId" = @projectId AND m.scope = 'project'`
		err := r.db.Replica().QueryRow(ctx, `SELECT name FROM projects WHERE id = @projectId`, pgx.NamedArgs{"projectId": projectID}).Scan(&recipients.ProjectName)
		if err != nil {
			return nil, errutil.NotFound("Project with ID '%s' not found", projectID).WithErrf("rotationFailureRecipients(projectId=%s): %w", projectID, err)
		}
	}
	rows, err := r.db.Replica().Query(ctx, `
		SELECT DISTINCT ON (m.id) u.id, coalesce(u.email, '')
		FROM memberships m
		JOIN users u ON u.id = m."actorUserId"
		JOIN membership_roles mr ON mr."membershipId" = m.id
		WHERE `+scopeFilter+` AND mr.role = 'admin' AND u."isGhost" = false`,
		pgx.NamedArgs{"orgId": orgID, "projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find rotation failure recipients").WithErrf("rotationFailureRecipients(orgId=%s): %w", orgID, err)
	}
	defer rows.Close()
	for rows.Next() {
		var userID uuid.UUID
		var email string
		if err := rows.Scan(&userID, &email); err != nil {
			return nil, errutil.DatabaseErr("Failed to find rotation failure recipients").WithErrf("rotationFailureRecipients(orgId=%s): %w", orgID, err)
		}
		recipients.UserIDs = append(recipients.UserIDs, userID)
		if email != "" {
			recipients.Emails = append(recipients.Emails, email)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to find rotation failure recipients").WithErrf("rotationFailureRecipients(orgId=%s): %w", orgID, err)
	}
	return recipients, nil
}

type lazyMailer struct{ w *Wiring }

func (m lazyMailer) SendMail(ctx context.Context, message mail.Message) (mail.Result, error) {
	return Resolve[mail.Mailer](m.w, Mailer).SendMail(ctx, message)
}

type rotationUserNotifier struct{ w *Wiring }

func (n rotationUserNotifier) NotifyCredentialRotationFailed(ctx context.Context, notifications []appconnservice.UserNotification) error {
	inputs := make([]notificationsservice.CreateInput, 0, len(notifications))
	for _, notification := range notifications {
		inputs = append(inputs, notificationsservice.CreateInput{
			UserID: notification.UserID.String(), OrgID: notification.OrgID.String(),
			Type:  notificationsmodels.TypeCredentialRotationFailed,
			Title: notification.Title, Body: notification.Body, Link: notification.Link,
		})
	}
	return Resolve[*notificationsservice.Service](n.w, InAppNotificationsService).CreateUserNotifications(ctx, inputs)
}

type appConnectionTelemetry struct{ w *Wiring }

func (t appConnectionTelemetry) Record(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, properties map[string]any) {
	distinctID := telemetryservice.DistinctID(actor)
	if actor.Actor == auth.ActorTypeUser && actor.Username != "" {
		distinctID = actor.Username
	}
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: event, DistinctID: distinctID,
		OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName, Properties: properties,
	})
}

// orgGatewaySubject is the org permission subject gateways are checked against.
type orgGatewaySubject struct{}

func (orgGatewaySubject) SubjectType() string { return "gateway" }
func (orgGatewaySubject) GetField(string) any { return nil }

var (
	orgAttachGateways = gocasl.DefineAction[orgGatewaySubject]("attach-gateways")

	orgAppConnectionActions = map[appconnservice.Action]gocasl.ActionFor[project.AppConnectionSubject]{
		appconnservice.ActionRead:              gocasl.DefineAction[project.AppConnectionSubject]("read"),
		appconnservice.ActionCreate:            gocasl.DefineAction[project.AppConnectionSubject]("create"),
		appconnservice.ActionEdit:              gocasl.DefineAction[project.AppConnectionSubject]("edit"),
		appconnservice.ActionDelete:            gocasl.DefineAction[project.AppConnectionSubject]("delete"),
		appconnservice.ActionConnect:           gocasl.DefineAction[project.AppConnectionSubject]("connect"),
		appconnservice.ActionRotateCredentials: gocasl.DefineAction[project.AppConnectionSubject]("rotate-credentials"),
	}
	projectAppConnectionActions = map[appconnservice.Action]gocasl.ActionFor[project.AppConnectionSubject]{
		appconnservice.ActionRead:              project.AppConnectionActionRead,
		appconnservice.ActionCreate:            project.AppConnectionActionCreate,
		appconnservice.ActionEdit:              project.AppConnectionActionEdit,
		appconnservice.ActionDelete:            project.AppConnectionActionDelete,
		appconnservice.ActionConnect:           project.AppConnectionActionConnect,
		appconnservice.ActionRotateCredentials: project.AppConnectionActionRotateCredentials,
	}
)

// appConnectionPermission resolves what an actor may do with app connections.
// TODO(port): org-permissions: the org side rebuilds the built-in admin and member rules for the
// two subjects it needs until the organizations unit exposes an org ability.
type appConnectionPermission struct{ permission *permission.Service }

func (p appConnectionPermission) Org(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) (appconnservice.Checker, error) {
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return nil, errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	grants, member, err := p.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, orgID)
	if err != nil {
		return nil, err
	}
	if !member {
		return nil, errutil.Forbidden(
			"You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
			orgID, actor.Actor)
	}
	allActions := gocasl.StringOrSlice{"read", "create", "edit", "delete", "connect", "rotate-credentials"}
	var rules []gocasl.JSONRule
	for _, grant := range grants {
		switch grant.Role {
		case "admin":
			rules = append(rules,
				gocasl.JSONRule{Action: allActions, Subject: gocasl.StringOrSlice{project.SubAppConnections}},
				gocasl.JSONRule{Action: gocasl.StringOrSlice{"attach-gateways"}, Subject: gocasl.StringOrSlice{"gateway"}})
		case "member":
			rules = append(rules,
				gocasl.JSONRule{Action: gocasl.StringOrSlice{"connect"}, Subject: gocasl.StringOrSlice{project.SubAppConnections}},
				gocasl.JSONRule{Action: gocasl.StringOrSlice{"attach-gateways"}, Subject: gocasl.StringOrSlice{"gateway"}})
		default:
			if grant.Permissions == nil {
				continue
			}
			var packed []gocasl.PackedRule
			if err := json.Unmarshal([]byte(*grant.Permissions), &packed); err != nil {
				return nil, errutil.InternalServer("Failed to read organization permissions").WithErrf("appConnectionPermission.Org(orgId=%s): %w", orgID, err)
			}
			rules = append(rules, gocasl.UnpackRules(packed)...)
		}
	}
	rulesJSON, err := json.Marshal(rules)
	if err != nil {
		return nil, errutil.InternalServer("Failed to read organization permissions").WithErrf("appConnectionPermission.Org(orgId=%s): %w", orgID, err)
	}
	ability, err := gocasl.LoadFromJSON(rulesJSON, gocasl.LoadOptions{FieldOps: permission.PermissionFieldOps()})
	if err != nil {
		return nil, errutil.InternalServer("Failed to read organization permissions").WithErrf("appConnectionPermission.Org(orgId=%s): %w", orgID, err)
	}
	return appConnectionChecker{ability: ability, actions: orgAppConnectionActions, org: ability}, nil
}

func (p appConnectionPermission) Project(ctx context.Context, actor *auth.Identity, projectID string) (appconnservice.Checker, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return nil, err
	}
	checker := appConnectionChecker{ability: result.Permission.Ability, actions: projectAppConnectionActions}
	checker.orgAbility = func(ctx context.Context) (*gocasl.Ability, error) {
		org, err := p.Org(ctx, actor, actor.OrgID)
		if err != nil {
			return nil, err
		}
		return org.(appConnectionChecker).org, nil
	}
	checker.ctx = ctx
	return checker, nil
}

// appConnectionChecker answers for one scope. Attaching a gateway is always an org permission,
// so a project checker loads the org ability the first time it is asked.
type appConnectionChecker struct {
	ability    *gocasl.Ability
	actions    map[appconnservice.Action]gocasl.ActionFor[project.AppConnectionSubject]
	org        *gocasl.Ability
	orgAbility func(ctx context.Context) (*gocasl.Ability, error)
	ctx        context.Context
}

func (c appConnectionChecker) Can(action appconnservice.Action, connectionID string) bool {
	return gocasl.Can(c.ability, c.actions[action], project.AppConnectionSubject{ConnectionID: connectionID})
}

func (c appConnectionChecker) Assert(action appconnservice.Action, connectionID string) error {
	if c.Can(action, connectionID) {
		return nil
	}
	name := c.actions[action].Name()
	refusal := errutil.Forbidden("You are not allowed to %s on %s", name, project.SubAppConnections).WithName("PermissionDenied")
	return auditlog.Denied(refusal, auditlog.Denial{Action: name, Subject: project.SubAppConnections})
}

func (c appConnectionChecker) AssertAttachGateways() error {
	org := c.org
	if org == nil {
		loaded, err := c.orgAbility(c.ctx)
		if err != nil {
			return err
		}
		org = loaded
	}
	if gocasl.Can(org, orgAttachGateways, orgGatewaySubject{}) {
		return nil
	}
	refusal := errutil.Forbidden("You are not allowed to attach-gateways on gateway").WithName("PermissionDenied")
	return auditlog.Denied(refusal, auditlog.Denial{Action: "attach-gateways", Subject: "gateway"})
}

// TODO(port): projects: read the project type through the projects service once it is ported.
type appConnectionProjects struct{ db pg.DB }

func (p appConnectionProjects) FindProjectType(ctx context.Context, projectID string) (appconnmodels.ProjectType, bool, error) {
	var projectType string
	err := p.db.Replica().QueryRow(ctx, `SELECT type FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).Scan(&projectType)
	if err == pgx.ErrNoRows {
		return "", false, nil
	}
	if err != nil {
		return "", false, errutil.DatabaseErr("Failed to load project").WithErrf("appConnectionProjects.FindProjectType(projectId=%s): %w", projectID, err)
	}
	return appconnmodels.ProjectType(projectType), true, nil
}

type appConnectionCipher struct{ kms *kms.Service }

func (c appConnectionCipher) pair(ctx context.Context, scope appconnmodels.Scope) (*kms.CipherPair, error) {
	if scope.ProjectID != "" {
		return c.kms.CreateCipherPairWithProjectDataKey(ctx, scope.ProjectID)
	}
	return c.kms.CreateCipherPairWithOrgDataKey(ctx, scope.OrgID)
}

func (c appConnectionCipher) Encrypt(ctx context.Context, scope appconnmodels.Scope, plaintext []byte) ([]byte, error) {
	pair, err := c.pair(ctx, scope)
	if err != nil {
		return nil, err
	}
	return pair.Encrypt(plaintext)
}

func (c appConnectionCipher) Decrypt(ctx context.Context, scope appconnmodels.Scope, ciphertext []byte) ([]byte, error) {
	pair, err := c.pair(ctx, scope)
	if err != nil {
		return nil, err
	}
	return pair.Decrypt(ciphertext)
}

type appConnectionPlan struct {
	license *license.Service
	limits  func() *licenseservice.Service
}

func (p appConnectionPlan) Features(ctx context.Context, orgID uuid.UUID) (appconnservice.PlanFeatures, error) {
	plan, err := p.license.GetPlan(ctx, orgID.String())
	if err != nil {
		return appconnservice.PlanFeatures{}, err
	}
	return appconnservice.PlanFeatures{Gateway: plan.Gateway, EnterpriseAppConnections: plan.EnterpriseAppConnections}, nil
}

func (p appConnectionPlan) AssertAppConnectionsWithin(ctx context.Context, orgID uuid.UUID, used func(ctx context.Context) (int, error), describe func(limit int) string) error {
	limits := p.limits().GetResourceLimits(ctx, orgID.String())
	count, err := used(ctx)
	if err != nil {
		return err
	}
	return limits.AssertWithin(licensemodels.ResourceAppConnectionsPerOrg, count, 1, describe)
}

type appConnectionGateways struct{ w *Wiring }

func (g appConnectionGateways) AssertAttachable(ctx context.Context, gatewayID, orgID uuid.UUID) error {
	attach := Resolve[*gatewayservice.AttachService](g.w, GatewayAttachServiceName)
	if err := attach.AssertGatewayBindingInOrg(ctx, gatewayID.String(), "", orgID.String()); err != nil {
		return err
	}
	return attach.AssertIndividualGatewayAllowed(ctx, orgID.String(), gatewayID.String(), "", "")
}

func (g appConnectionGateways) AssertPoolAttachable(ctx context.Context, actor *auth.Identity, poolID, orgID uuid.UUID) error {
	return Resolve[*gatewayservice.AttachService](g.w, GatewayAttachServiceName).ResolveAttachableGatewayFromPool(ctx, actor, poolID.String(), orgID.String())
}

func (g appConnectionGateways) RunWithPoolFailover(ctx context.Context, poolID uuid.UUID, _ appconnmodels.Method, work func(context.Context, uuid.UUID) error) (uuid.UUID, error) {
	used, err := Resolve[*gatewayservice.RoutingService](g.w, GatewayRoutingServiceName).RunWithPoolFailover(ctx,
		gatewayservice.PoolFailover{PoolID: poolID.String()},
		func(ctx context.Context, gatewayID string) error {
			id, err := uuid.Parse(gatewayID)
			if err != nil {
				return errutil.InternalServer("Invalid gateway ID").WithErrf("appConnectionGateways.RunWithPoolFailover(%s): %w", gatewayID, err)
			}
			return work(ctx, id)
		})
	if err != nil {
		return uuid.Nil, err
	}
	return uuid.Parse(used)
}

// TODO(port): user-accounts — reconstruct the callback actor through the session actor service.
type gitHubManifestActors struct{ db pg.DB }

func (a gitHubManifestActors) ManifestActor(ctx context.Context, id, orgID uuid.UUID, method auth.ActorAuthMethod) (*auth.Identity, error) {
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: id, OrgID: orgID, AuthMethod: method}
	err := a.db.Primary().QueryRow(ctx, `SELECT username, coalesce(email, ''), coalesce("superAdmin", false) FROM users WHERE id=$1`, id).
		Scan(&actor.Username, &actor.Email, &actor.IsSuperAdmin)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // deleted user
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load manifest actor").WithErrf("gitHubManifestActors.ManifestActor: %w", err)
	}
	actor.UserAuthInfo = &auth.UserAuthInfo{}
	return actor, nil
}

type appConnectionJobSlots struct{ keyStore keystore.KeyStore }

func (s appConnectionJobSlots) IncrementIfUnderLimit(ctx context.Context, key string, limit int64, expiry time.Duration) (bool, error) {
	count, err := s.keyStore.IncrementByAndRefreshExpiryIfUnderLimit(ctx, key, limit, expiry)
	if err != nil {
		return false, err
	}
	return count != keystore.Rejected, nil
}

func (s appConnectionJobSlots) DecrementOrDelete(ctx context.Context, key string) error {
	_, err := s.keyStore.DecrementByOrDelete(ctx, key)
	return err
}
