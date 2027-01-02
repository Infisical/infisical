package server

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	alertservice "github.com/infisical/api/internal/domain/platform/alerting/service"
	alertstore "github.com/infisical/api/internal/domain/platform/alerting/store"
	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	appconnservice "github.com/infisical/api/internal/domain/platform/appconnection/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	botsservice "github.com/infisical/api/internal/domain/platform/projectbot/service"
	synchandler "github.com/infisical/api/internal/domain/secretsmanager/secretsync/handler"
	syncmodels "github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	_ "github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers"
	syncservice "github.com/infisical/api/internal/domain/secretsmanager/secretsync/service"
	syncstore "github.com/infisical/api/internal/domain/secretsmanager/secretsync/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/gocasl"
)

const SecretSyncs = "secretsmanager/secretsync"

func init() {
	var handler *synchandler.Handler
	RegisterDomain(Domain{
		Name: SecretSyncs,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := syncservice.New(ctx, w.Logger, &syncservice.Deps{
				Store:       syncstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permissions: syncPermissions{w.Services.Platform.Permission},
				Projects:    syncProjects{bots: func() *botsservice.Service { return Resolve[*botsservice.Service](w, ProvidedProjectBot) }},
				Orgs:        syncOrgs{w.Infra.DB},
				Plans:       syncPlans{w: w},
				Folders:     syncFolders{w.Infra.DB},
				Connections: syncConnections{conns: func() *appconnservice.Service { return Resolve[*appconnservice.Service](w, AppConnections) }},
				Jobs:        syncJobs{keyStore: w.Infra.KeyStore, queue: w.Infra.Queue},
				SecretKeys:  syncSecretKeys{w.Infra.DB},
				Alerts:      syncAlerts{alerts: func() *alertservice.Service { return Resolve[*alertservice.Service](w, AlertingServiceName) }},
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) syncservice.Stores {
					return syncservice.Stores{Syncs: syncstore.NewPostgres(c)}
				}),
				Locks:           syncLocks{w.Infra.KeyStore},
				ConnectionSlots: syncConnectionSlots{w.Infra.KeyStore},
				Credentials:     syncCredentials{conns: func() *appconnservice.Service { return Resolve[*appconnservice.Service](w, AppConnections) }},
				Secrets:         syncSecrets{w.Services.SecretManager.Secret},
				SecretWriter:    syncSecretWriter{},
				Failures:        syncFailureNotices{w.Infra.Queue},
				Audit:           w.Services.Platform.AuditLog,
				Providers:       newSecretSyncProviderDeps(w),
			})
			Provide(w, SecretSyncs, svc)
			if err := w.Infra.Queue.StartWorker(queue.QueueAppConnectionSecretSync, svc.HandleJob, queue.WorkerOptions{}); err != nil {
				return err
			}
			handler = synchandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/secret-syncs", handler.Register)
		},
	})
}

type syncPermissions struct{ permission *permission.Service }

func (p syncPermissions) ForProject(ctx context.Context, actor *auth.Identity, projectID string) (syncservice.Permission, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return nil, err
	}
	return syncPermission{ability: result.Permission.Ability}, nil
}

type syncPermission struct{ ability *gocasl.Ability }

var syncActions = map[syncservice.Action]gocasl.ActionFor[project.SecretSyncSubject]{
	syncservice.ActionRead:          project.SecretSyncActionRead,
	syncservice.ActionCreate:        project.SecretSyncActionCreate,
	syncservice.ActionEdit:          project.SecretSyncActionEdit,
	syncservice.ActionDelete:        project.SecretSyncActionDelete,
	syncservice.ActionSyncSecrets:   project.SecretSyncActionSyncSecrets,
	syncservice.ActionImportSecrets: project.SecretSyncActionImportSecrets,
	syncservice.ActionRemoveSecrets: project.SecretSyncActionRemoveSecrets,
}

func (p syncPermission) CanSync(action syncservice.Action, subject *syncservice.Subject) bool {
	if subject == nil {
		return gocasl.Can(p.ability, syncActions[action], project.SecretSyncSubject{})
	}
	return gocasl.Can(p.ability, syncActions[action], project.SecretSyncSubject{
		Environment: subject.Environment, SecretPath: subject.SecretPath, ConnectionID: subject.ConnectionID,
	})
}

// CanDescribeSecrets is SecretReadAccess.can(DescribeSecret): the legacy read action also counts.
func (p syncPermission) CanDescribeSecrets(environment, secretPath string) bool {
	subject := project.SecretSubject{Environment: environment, SecretPath: secretPath}
	return gocasl.Can(p.ability, project.SecretActionDescribeSecret, subject) ||
		gocasl.Can(p.ability, project.SecretActionDescribeAndReadValue, subject)
}

type syncProjects struct{ bots func() *botsservice.Service }

func (p syncProjects) UsesSecretV2Bridge(ctx context.Context, projectID string) (bool, error) {
	key, err := p.bots().GetBotKey(ctx, projectID, false)
	if err != nil {
		return false, err
	}
	return key.UseSecretV2Bridge, nil
}

// TODO(port): org: read through the org service once it exposes the setting.
type syncOrgs struct{ db pg.DB }

func (o syncOrgs) BlocksDuplicateDestinations(ctx context.Context, orgID uuid.UUID) (bool, error) {
	var blocked bool
	err := o.db.Replica().QueryRow(ctx, `SELECT "blockDuplicateSecretSyncDestinations" FROM organizations WHERE id = @id`,
		pgx.NamedArgs{"id": orgID}).Scan(&blocked)
	if err == pgx.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, errutil.DatabaseErr("Failed to read organization").WithErrf("syncOrgs.BlocksDuplicateDestinations: %w", err)
	}
	return blocked, nil
}

type syncPlans struct{ w *Wiring }

func (p syncPlans) license() *licenseservice.Service {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName)
}

func (p syncPlans) GetPlan(ctx context.Context, orgID string) *licensemodels.Plan {
	return p.license().GetPlan(ctx, orgID)
}

func (p syncPlans) GetResourceLimits(ctx context.Context, orgID string) licensemodels.ResourceLimits {
	return p.license().GetResourceLimits(ctx, orgID)
}

// TODO(port): secret-folders: use the folder service once it exposes path lookups.
type syncFolders struct{ db pg.DB }

const syncFolderTree = `WITH RECURSIVE folders AS (
 SELECT f.id, f."envId", '/'::text AS path
 FROM secret_folders f JOIN project_environments e ON e.id = f."envId"
 WHERE e."projectId" = @project AND e.slug = @environment AND e."deleteAfter" IS NULL AND f."parentId" IS NULL
 UNION ALL
 SELECT f.id, f."envId", rtrim(p.path, '/') || '/' || f.name
 FROM secret_folders f JOIN folders p ON p.id = f."parentId" AND p."envId" = f."envId"
 WHERE COALESCE(f."isReserved", false) = false
)
SELECT id, path FROM folders`

func (f syncFolders) query(ctx context.Context, where string, projectID, environment, path string) ([]syncmodels.Folder, error) {
	rows, err := f.db.Primary().Query(ctx, syncFolderTree+" WHERE "+where+" ORDER BY path",
		pgx.NamedArgs{"project": projectID, "environment": environment, "path": path})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folders").WithErrf("syncFolders.query: %w", err)
	}
	folders, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (syncmodels.Folder, error) {
		var out syncmodels.Folder
		return out, row.Scan(&out.ID, &out.Path)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folders").WithErrf("syncFolders.query: %w", err)
	}
	return folders, nil
}

func (f syncFolders) Find(ctx context.Context, projectID, environment, path string) (*syncmodels.Environment, *syncmodels.Folder, error) {
	folders, err := f.query(ctx, "path = @path", projectID, environment, path)
	if err != nil || len(folders) == 0 {
		return nil, nil, err
	}
	var env syncmodels.Environment
	err = f.db.Primary().QueryRow(ctx, `SELECT id, name, slug FROM project_environments WHERE "projectId" = @project AND slug = @environment AND "deleteAfter" IS NULL`,
		pgx.NamedArgs{"project": projectID, "environment": environment}).Scan(&env.ID, &env.Name, &env.Slug)
	if err != nil {
		return nil, nil, errutil.DatabaseErr("Failed to find environment").WithErrf("syncFolders.Find: %w", err)
	}
	return &env, &folders[0], nil
}

func (f syncFolders) Tree(ctx context.Context, projectID, environment, path string) ([]syncmodels.Folder, error) {
	return f.query(ctx, "path = @path OR path LIKE rtrim(@path, '/') || '/%'", projectID, environment, path)
}

type syncConnections struct {
	conns func() *appconnservice.Service
}

func (c syncConnections) ConnectForProject(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, projectID, app string) (syncmodels.Connection, error) {
	conn, err := c.conns().ConnectForProject(ctx, actor, connectionID, projectID, appconnmodels.Provider(app))
	if err != nil {
		return syncmodels.Connection{}, err
	}
	return syncmodels.Connection{ID: conn.ID, Name: conn.Name, App: string(conn.App), OrgID: conn.OrgID}, nil
}

// syncJobs enqueues onto the secret-sync queue with the TS job options.
type syncJobs struct {
	keyStore keystore.KeyStore
	queue    *queue.Service
}

func (j syncJobs) IsLocked(ctx context.Context, syncID uuid.UUID) (bool, error) {
	v, err := j.keyStore.GetItem(ctx, keystore.PrefixSecretSyncLock(syncID.String()))
	return v != "", err
}

func (j syncJobs) QueueSync(ctx context.Context, syncID uuid.UUID) error {
	return j.RequeueSync(ctx, syncID, 0)
}

func (j syncJobs) RequeueSync(ctx context.Context, syncID uuid.UUID, failedToAcquireLockCount int) error {
	payload := map[string]any{"syncId": syncID}
	if failedToAcquireLockCount > 0 {
		payload["failedToAcquireLockCount"] = failedToAcquireLockCount
	}
	return j.queue.Enqueue(ctx, queue.QueueAppConnectionSecretSync, queue.JobSecretSyncSyncSecrets, payload, queue.JobOptions{
		DeduplicationID: "secret-sync-sync-secrets-" + syncID.String(),
		Delay:           secretSyncRequeueDelay(failedToAcquireLockCount),
		Attempts:        5,
		Backoff:         secretSyncRetry,
	})
}

func (j syncJobs) QueueImport(ctx context.Context, syncID uuid.UUID, behavior syncmodels.ImportBehavior) error {
	return j.queue.Enqueue(ctx, queue.QueueAppConnectionSecretSync, queue.JobSecretSyncImportSecrets,
		map[string]any{"syncId": syncID, "importBehavior": behavior}, queue.JobOptions{JobID: uuid.NewString(), Attempts: 1})
}

func (j syncJobs) QueueRemove(ctx context.Context, syncID uuid.UUID, deleteSyncOnComplete bool) error {
	return j.queue.Enqueue(ctx, queue.QueueAppConnectionSecretSync, queue.JobSecretSyncRemoveSecrets,
		map[string]any{"syncId": syncID, "deleteSyncOnComplete": deleteSyncOnComplete}, queue.JobOptions{JobID: uuid.NewString(), Attempts: 1})
}

// TODO(port): secrets: read through the secrets service once it exposes keys by folder.
type syncSecretKeys struct{ db pg.DB }

func (k syncSecretKeys) KeysByFolder(ctx context.Context, _ string, folders []syncmodels.Folder) (map[uuid.UUID][]string, error) {
	ids := make([]uuid.UUID, len(folders))
	for i, f := range folders {
		ids[i] = f.ID
	}
	rows, err := k.db.Replica().Query(ctx, `SELECT "folderId", key FROM secrets_v2 WHERE "folderId" = ANY(@ids) AND type = 'shared' ORDER BY key`,
		pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to read secrets").WithErrf("syncSecretKeys.KeysByFolder: %w", err)
	}
	defer rows.Close()
	out := map[uuid.UUID][]string{}
	for rows.Next() {
		var folderID uuid.UUID
		var key string
		if err := rows.Scan(&folderID, &key); err != nil {
			return nil, errutil.DatabaseErr("Failed to read secrets").WithErrf("syncSecretKeys.KeysByFolder: %w", err)
		}
		out[folderID] = append(out[folderID], key)
	}
	return out, rows.Err()
}

type syncAlerts struct{ alerts func() *alertservice.Service }

// secretSyncAlertResource is SECRET_SYNC_RESOURCE_TYPE of the TS backend.
const secretSyncAlertResource = "secret.sync"

func (a syncAlerts) DeleteForSync(ctx context.Context, tx *pgtx.Tx, syncID uuid.UUID) error {
	_, err := a.alerts().DeleteForResources(ctx, tx, alertstore.Selector{ResourceType: secretSyncAlertResource, ResourceIDs: []string{syncID.String()}})
	return err
}
