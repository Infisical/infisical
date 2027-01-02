package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	alertservice "github.com/infisical/api/internal/domain/platform/alerting/service"
	alertstore "github.com/infisical/api/internal/domain/platform/alerting/store"
	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	appconnservice "github.com/infisical/api/internal/domain/platform/appconnection/service"
	providersmodels "github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	providersservice "github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	notificationsmodels "github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	notificationsservice "github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	rotationhandler "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/handler"
	rotationmodels "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/sqlcredentials"
	rotationservice "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/service"
	rotationstore "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/limits"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/platform/redlock"
	"github.com/infisical/api/internal/services/kms"
)

const secretRotationServiceName = "secretsmanager/secretrotation"

func init() {
	var handler *rotationhandler.Handler
	var rotationService *rotationservice.Service
	RegisterDomain(Domain{
		Name: secretRotationServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := rotationservice.New(ctx, w.Logger, &rotationservice.Deps{
				Store:       rotationstore.NewPostgres(conn),
				Runner:      pgtx.NewRunner(w.Infra.DB, rotationstore.NewPostgres),
				Permissions: rotationPermissions{w: w, conn: conn},
				License:     rotationLicense{w},
				Cipher:      rotationCipher{w.Services.Platform.KMS},
				Folders:     rotationFolders{db: w.Infra.DB},
				Alerts:      rotationAlerts{w},
				Secrets:     rotationSecrets{cache: secretCache{db: w.Infra.DB, keyStore: w.Infra.KeyStore}},
				Providers:   rotationProviders{w},
				Connections: rotationConnections{w},
				Projects:    rotationProjects{db: w.Infra.DB},
				Limits:      rotationLimits{w},
				Locks:       rotationLocks{w},
				Queue:       rotationQueue{queue: w.Infra.Queue, developmentMode: w.Infra.Config.IsRotationDevelopmentMode},
				Audit:       w.Services.Platform.AuditLog,
				Notifier:    rotationNotifier{w},
				Clock: rotationmodels.Clock{
					Now: nil, DevelopmentMode: w.Infra.Config.IsRotationDevelopmentMode, TestMode: w.Infra.Config.IsTestMode,
				},
			})
			rotationService = svc
			Provide(w, secretRotationServiceName, svc)
			if w.Infra.Queue != nil {
				if err := startRotationWorkers(w.Infra.Queue, svc); err != nil {
					return err
				}
			}
			handler = rotationhandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			registerRotationCron(w, rotationService)
			w.Router.Route("/api/v2/secret-rotations", handler.Register)
		},
	})
}

// rotationPermissions is getSecretsPermission for actors without folder grants.
// TODO(port): secrets — evaluate folder grants through the secrets permission service.
type rotationPermissions struct {
	w    *Wiring
	conn pgtx.Conn
}

func (p rotationPermissions) SecretsPermission(ctx context.Context, actor *auth.Identity, projectID string) (rotationservice.Ability, error) {
	result, err := p.w.Services.Platform.Permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ProjectID: projectID, ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return nil, err
	}
	builtInAdmin := false
	for _, membership := range result.Memberships {
		for _, role := range membership.Roles {
			builtInAdmin = builtInAdmin || role.Role == "admin"
		}
	}
	if !builtInAdmin {
		var hasFolderGrants bool
		err := p.conn.Reader(pgtx.Primary).QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM additional_privileges WHERE "projectId"=@project
			AND "folderId" IS NOT NULL AND
			(("actorUserId"=@actor AND @isUser) OR ("actorIdentityId"=@actor AND NOT @isUser)))`,
			pgx.NamedArgs{"project": projectID, "actor": actor.ActorID, "isUser": actor.Actor == auth.ActorTypeUser}).Scan(&hasFolderGrants)
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to check secret folder grants").WithErr(err)
		}
		if hasFolderGrants {
			return nil, errutil.NotImplemented("Secret rotation permissions with folder grants require Secrets")
		}
	}
	return result.Permission.Rules, nil
}

type rotationLicense struct{ w *Wiring }

func (l rotationLicense) HasSecretRotation(ctx context.Context, orgID uuid.UUID) bool {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetPlan(ctx, orgID.String()).Has(licensemodels.FeatureSecretRotation)
}

type rotationCipher struct{ kms *kms.Service }

func (c rotationCipher) Encrypt(ctx context.Context, projectID string, plaintext []byte) ([]byte, error) {
	pair, err := c.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return pair.Encrypt(plaintext)
}

func (c rotationCipher) Decrypt(ctx context.Context, projectID string, ciphertext []byte) ([]byte, error) {
	pair, err := c.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return pair.Decrypt(ciphertext)
}

// TODO(port): secret-folder — use the folder service once it is on the new layout.
type rotationFolders struct{ db pg.DB }

func (f rotationFolders) FindByPath(ctx context.Context, projectID, environment, secretPath string) (*rotationmodels.Location, error) {
	folderID, ok, err := proxiedFolders(f).FindByPath(ctx, projectID, environment, secretPath)
	if err != nil || !ok {
		return nil, err
	}
	loc := rotationmodels.Location{ProjectID: projectID, FolderPath: "/" + strings.Trim(secretPath, "/")}
	err = f.db.Replica().QueryRow(ctx, `
		SELECT f.id, e.id, e.slug, e.name FROM secret_folders f JOIN project_environments e ON e.id = f."envId"
		WHERE f.id = @folderId`, pgx.NamedArgs{"folderId": folderID}).Scan(&loc.FolderID, &loc.EnvID, &loc.EnvSlug, &loc.EnvName)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder").WithErrf("rotationFolders.FindByPath: %w", err)
	}
	return &loc, nil
}

type rotationAlerts struct{ w *Wiring }

func (a rotationAlerts) DeleteForResourceIDs(ctx context.Context, tx *pgtx.Tx, resourceIDs []string) error {
	_, err := Resolve[*alertservice.Service](a.w, AlertingServiceName).DeleteForResources(ctx, tx, alertstore.Selector{
		ResourceType: rotationAlertResourceType, ResourceIDs: resourceIDs,
	})
	return err
}

func (a rotationAlerts) ListRotationResourceIDs(ctx context.Context, after *string, limit int) ([]string, error) {
	return Resolve[*alertservice.Service](a.w, AlertingServiceName).ListResourceIDs(ctx, rotationAlertResourceType, after, limit)
}

const rotationAlertResourceType = "secret.rotation"

// TODO(port): secrets-crud — write rotation secrets through the secrets service (fnSecretBulkInsert,
// fnSecretBulkUpdate, fnSecretBulkDelete: blind indexes, versions, folder commits, the secret sync queue).
type rotationSecrets struct{ cache secretCache }

var errRotationSecretsUnsupported = errutil.NotImplemented("Writing the secrets of a secret rotation is not supported in this version")

func (rotationSecrets) ConflictingKeys(context.Context, *pgtx.Tx, uuid.UUID, []string) ([]string, error) {
	return nil, errRotationSecretsUnsupported
}

func (rotationSecrets) Insert(context.Context, *pgtx.Tx, rotationservice.SecretsWrite) ([]uuid.UUID, error) {
	return nil, errRotationSecretsUnsupported
}

func (rotationSecrets) UpdateValues(context.Context, *pgtx.Tx, rotationservice.SecretsWrite) error {
	return errRotationSecretsUnsupported
}

func (rotationSecrets) Rename(context.Context, *pgtx.Tx, rotationservice.SecretsRename) error {
	return errRotationSecretsUnsupported
}

func (rotationSecrets) Move(context.Context, *pgtx.Tx, rotationservice.SecretsMove) error {
	return errRotationSecretsUnsupported
}

func (rotationSecrets) DeleteShared(context.Context, *pgtx.Tx, rotationmodels.Location, []string) error {
	return errRotationSecretsUnsupported
}

func (s rotationSecrets) AfterChange(ctx context.Context, _ uuid.UUID, loc rotationmodels.Location) error {
	return s.cache.InvalidateProject(ctx, loc.ProjectID)
}

// TODO(port): secret-rotation — provider clients (SQL, Redis, MongoDB, LDAP, AWS, Azure, GCP, Unix/Linux).
type rotationProviders struct{ w *Wiring }

func rotationProviderUnsupported(t rotationmodels.Type) error {
	return errutil.NotImplemented("%s Rotation is not supported in this version", t.Name())
}

func (p rotationProviders) sql(ctx context.Context, t *rotationservice.Target) (*sqlcredentials.Provider, error) {
	var app providersmodels.App
	switch t.Type {
	case rotationmodels.TypePostgresCredentials, rotationmodels.TypeMySQLCredentials,
		rotationmodels.TypeMsSQLCredentials, rotationmodels.TypeOracleDBCredentials:
		app = providersmodels.App(t.Type.ConnectionApp())
	default:
		return nil, rotationProviderUnsupported(t.Type)
	}
	connection, err := Resolve[*appconnservice.Service](p.w, AppConnections).Reveal(ctx, t.ConnectionID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if connection == nil {
		return nil, errutil.NotFound("Could not find App Connection with ID %s", t.ConnectionID)
	}
	// TODO(port): gateway — tunnel SQL rotations through the connection's gateway.
	if connection.GatewayID != nil || connection.GatewayPoolID != nil {
		return nil, errutil.NotImplemented("Rotating credentials through a gateway is not supported in this version").WithShownMessage()
	}
	credentials, err := json.Marshal(connection.Credentials)
	if err != nil {
		return nil, errutil.InternalServer("Failed to read app connection credentials").WithErr(err)
	}
	runner := &rotationSQLRunner{
		lookups: Resolve[*providersservice.Lookups](p.w, AppConnectionLookups), app: app, credentials: credentials,
		server: sqlcredentials.Server{
			Host: connection.Credentials.String("host"), Username: connection.Credentials.String("username"),
			Database: connection.Credentials.String("database"),
		},
	}
	return sqlcredentials.New(runner, t.Parameters, app == providersmodels.AppOracleDB)
}

func (p rotationProviders) Issue(ctx context.Context, t *rotationservice.Target, _ json.RawMessage) (json.RawMessage, error) {
	provider, err := p.sql(ctx, t)
	if err != nil {
		return nil, err
	}
	return provider.Issue(ctx)
}

func (p rotationProviders) Rotate(ctx context.Context, t *rotationservice.Target, _, _ json.RawMessage) (json.RawMessage, error) {
	provider, err := p.sql(ctx, t)
	if err != nil {
		return nil, err
	}
	return provider.Rotate(ctx, t.ActiveIndex)
}

func (p rotationProviders) Revoke(ctx context.Context, t *rotationservice.Target, credentials []json.RawMessage) error {
	provider, err := p.sql(ctx, t)
	if err != nil {
		return err
	}
	return provider.Revoke(ctx, credentials)
}

func (p rotationProviders) Check(ctx context.Context, t *rotationservice.Target, active json.RawMessage) error {
	provider, err := p.sql(ctx, t)
	if err != nil {
		return err
	}
	return provider.Check(ctx, active)
}

func (p rotationProviders) SecretsPayload(t *rotationservice.Target, credentials json.RawMessage) ([]rotationservice.SecretValue, error) {
	switch t.Type {
	case rotationmodels.TypePostgresCredentials, rotationmodels.TypeMySQLCredentials,
		rotationmodels.TypeMsSQLCredentials, rotationmodels.TypeOracleDBCredentials:
	default:
		return nil, rotationProviderUnsupported(t.Type)
	}
	values, err := sqlcredentials.SecretsPayload(t.SecretsMapping, credentials)
	if err != nil {
		return nil, err
	}
	out := make([]rotationservice.SecretValue, len(values))
	for i, v := range values {
		out[i] = rotationservice.SecretValue{Key: v.Key, Value: v.Value}
	}
	return out, nil
}

type rotationSQLRunner struct {
	lookups     *providersservice.Lookups
	app         providersmodels.App
	credentials []byte
	server      sqlcredentials.Server
}

func (r *rotationSQLRunner) Server() sqlcredentials.Server { return r.server }

func (r *rotationSQLRunner) Run(ctx context.Context, login *sqlcredentials.Credential, work func(context.Context, *sql.Tx) error) error {
	var as *providersservice.SQLLogin
	if login != nil {
		as = &providersservice.SQLLogin{Username: login.Username, Password: login.Password}
	}
	err := r.lookups.RunSQL(ctx, r.app, r.credentials, as, func(ctx context.Context, tx *sql.Tx, _ providersservice.SQLServer) error {
		return work(ctx, tx)
	})
	if blocked := providersservice.EgressMessage(err); err != nil && blocked != "" {
		return errors.New(blocked)
	}
	return err
}

func (r *rotationSQLRunner) AlterLogin(username, password string) string {
	return providersservice.AlterLoginStatement(r.app, username, password)
}

func (r *rotationSQLRunner) RoleUsername(username string) string {
	return providersservice.RoleUsername(username, r.server.Host)
}

func (r *rotationSQLRunner) PingStatement() string {
	if r.app == providersmodels.AppOracleDB {
		return "SELECT 1 FROM DUAL"
	}
	return "Select 1"
}

type rotationConnections struct{ w *Wiring }

func (c rotationConnections) ConnectForProject(ctx context.Context, actor *auth.Identity, apps []string, connectionID uuid.UUID, projectID string) (*rotationmodels.Connection, error) {
	providers := make([]appconnmodels.Provider, 0, len(apps))
	for _, app := range apps {
		providers = append(providers, appconnmodels.Provider(app))
	}
	revealed, err := Resolve[*appconnservice.Service](c.w, AppConnections).ConnectForProject(ctx, actor, connectionID, projectID, providers...)
	if err != nil {
		return nil, err
	}
	return &rotationmodels.Connection{ID: revealed.ID, Name: revealed.Name, App: string(revealed.App), OrgID: revealed.OrgID}, nil
}

// TODO(port): projects — read the project version through the projects service.
type rotationProjects struct{ db pg.DB }

func (p rotationProjects) UsesSecretsV2(ctx context.Context, projectID string) (bool, error) {
	var version int
	err := p.db.Replica().QueryRow(ctx, `SELECT version FROM projects WHERE id = $1`, projectID).Scan(&version)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find project").WithErrf("rotationProjects.UsesSecretsV2(%s): %w", projectID, err)
	}
	return version == 3, nil
}

type rotationLimits struct{ w *Wiring }

func (l rotationLimits) AssertRotationsWithin(ctx context.Context, orgID uuid.UUID, used int, describe func(limitMax int) string) error {
	license := Resolve[*licenseservice.Service](l.w, licenseServiceName)
	return limits.ForPlan(true, envResourceLimits{license.GetResourceLimits(ctx, orgID.String())}).AssertWithin(limits.Check{
		Limit: string(licensemodels.ResourceSecretRotationsPerProject), Used: used, Describe: describe,
	})
}

// rotationLockTTL matches the 60 second SecretRotationLock the TS rotation takes.
const rotationLockTTL = 60 * time.Second

type rotationLocks struct{ w *Wiring }

func (l rotationLocks) IsRotating(ctx context.Context, rotationID uuid.UUID) (bool, error) {
	value, err := l.w.Infra.KeyStore.GetItem(ctx, keystore.PrefixSecretRotationLock(rotationID.String()))
	if err != nil {
		return false, err
	}
	return value != "", nil
}

func (l rotationLocks) LockRotation(ctx context.Context, rotationID uuid.UUID) (func(), error) {
	lock, err := Resolve[*redlock.Redlock](l.w, ProvidedRedlock).Acquire(ctx, []string{keystore.PrefixSecretRotationLock(rotationID.String())}, rotationLockTTL)
	if err != nil {
		if redlock.IsLockHeldByAnotherOwner(err) {
			return nil, rotationservice.ErrLockHeld
		}
		return nil, err
	}
	return func() { _ = lock.Release(context.WithoutCancel(ctx)) }, nil
}

type rotationQueue struct {
	queue           *queue.Service
	developmentMode bool
}

func (q rotationQueue) EnqueueRotation(ctx context.Context, job rotationservice.RotationJob, nextRotationAt *time.Time) error {
	opts := queue.JobOptions{
		JobID:    "secret-rotation-v2-rotate-" + job.RotationID.String(),
		Attempts: 5,
		Backoff:  &queue.Backoff{Type: queue.BackoffExponential, Delay: time.Second},
	}
	if q.developmentMode {
		opts.Attempts = 1
	}
	if nextRotationAt != nil {
		opts.Delay = time.Until(*nextRotationAt)
	}
	return q.queue.Enqueue(ctx, queue.QueueSecretRotationV2RotateSecrets, queue.JobSecretRotationV2RotateSecrets, job, opts)
}

func (q rotationQueue) EnqueueFailureNotification(ctx context.Context, rotation rotationservice.FailedRotation) error {
	return q.queue.Enqueue(ctx, queue.QueueSecretRotationV2, queue.JobSecretRotationV2SendNotification,
		map[string]any{"secretRotation": rotation}, queue.JobOptions{
			JobID:    "secret-rotation-v2-notifications-" + rotation.ID.String(),
			Attempts: 5,
			Backoff:  &queue.Backoff{Type: queue.BackoffExponential, Delay: time.Second},
		})
}

func startRotationWorkers(q *queue.Service, svc *rotationservice.Service) error {
	err := q.StartWorker(queue.QueueSecretRotationV2RotateSecrets, func(ctx context.Context, job *queue.Job) error {
		var payload rotationservice.RotationJob
		if err := json.Unmarshal(job.Payload, &payload); err != nil {
			return err
		}
		return svc.RunRotationJob(ctx, payload, rotationservice.JobAttempt{
			JobID: job.ID, Number: job.AttemptsMade + 1, MaxAttempts: job.MaxAttempts,
		})
	}, queue.WorkerOptions{})
	if err != nil {
		return err
	}
	return q.StartWorker(queue.QueueSecretRotationV2, func(ctx context.Context, job *queue.Job) error {
		switch job.Name {
		case queue.JobSecretRotationV2QueueRotations:
			return svc.QueueDueRotations(ctx)
		case queue.JobSecretRotationV2SendNotification:
			var payload struct {
				SecretRotation rotationservice.FailedRotation `json:"secretRotation"`
			}
			if err := json.Unmarshal(job.Payload, &payload); err != nil {
				return err
			}
			return svc.NotifyFailure(ctx, payload.SecretRotation)
		}
		return nil
	}, queue.WorkerOptions{})
}

func registerRotationCron(w *Wiring, svc *rotationservice.Service) {
	pattern := "0 0 * * *"
	if w.Infra.Config.IsRotationDevelopmentMode {
		pattern = "* * * * *"
	}
	job := cron.Job{
		Name: cron.JobSecretRotationV2QueueRotations, Pattern: pattern, RunHashTTL: 72 * time.Hour,
		Handler: func(ctx context.Context) error {
			err := w.Infra.Queue.Enqueue(ctx, queue.QueueSecretRotationV2, queue.JobSecretRotationV2QueueRotations, nil,
				queue.JobOptions{JobID: cron.JobSecretRotationV2QueueRotations})
			if err != nil {
				return err
			}
			if err := svc.ReapOrphanedAlerts(ctx); err != nil {
				w.Logger.ErrorContext(ctx, "failed to reap orphaned secret rotation alerts", "error", err)
			}
			return nil
		},
	}
	if err := Resolve[*cron.Manager](w, ProvidedCron).Register(job); err != nil {
		panic("server: registering cron " + job.Name + ": " + err.Error())
	}
}

// TODO(port): memberships-groups — read the project admins through the memberships service.
type rotationNotifier struct{ w *Wiring }

func (n rotationNotifier) ProjectAdmins(ctx context.Context, projectID string) (*rotationservice.ProjectAdmins, error) {
	admins := &rotationservice.ProjectAdmins{}
	err := n.w.Infra.DB.Replica().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @projectId`,
		pgx.NamedArgs{"projectId": projectID}).Scan(&admins.OrgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // a deleted project has nobody to notify
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project").WithErrf("rotationNotifier.ProjectAdmins(%s): %w", projectID, err)
	}
	rows, err := n.w.Infra.DB.Replica().Query(ctx, `
		SELECT DISTINCT u.id
		FROM memberships m
		JOIN users u ON u.id = m."actorUserId"
		JOIN membership_roles mr ON mr."membershipId" = m.id
		WHERE m."scopeProjectId" = @projectId AND m.scope = 'project' AND mr.role = 'admin' AND u."isGhost" = false`,
		pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project admins").WithErrf("rotationNotifier.ProjectAdmins(%s): %w", projectID, err)
	}
	admins.UserIDs, err = pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project admins").WithErrf("rotationNotifier.ProjectAdmins(%s): %w", projectID, err)
	}
	return admins, nil
}

func (n rotationNotifier) NotifyRotationFailed(ctx context.Context, notifications []rotationservice.FailureNotification) error {
	inputs := make([]notificationsservice.CreateInput, 0, len(notifications))
	for _, notification := range notifications {
		inputs = append(inputs, notificationsservice.CreateInput{
			UserID: notification.UserID.String(), OrgID: notification.OrgID.String(),
			Type:  notificationsmodels.TypeSecretRotationFailed,
			Title: notification.Title, Body: notification.Body, Link: notification.Link,
		})
	}
	return Resolve[*notificationsservice.Service](n.w, InAppNotificationsService).CreateUserNotifications(ctx, inputs)
}
