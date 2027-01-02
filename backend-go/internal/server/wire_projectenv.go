package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/metric"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	envhandler "github.com/infisical/api/internal/domain/platform/projectenv/handler"
	envmodels "github.com/infisical/api/internal/domain/platform/projectenv/models"
	envservice "github.com/infisical/api/internal/domain/platform/projectenv/service"
	envstore "github.com/infisical/api/internal/domain/platform/projectenv/store"
	projectstore "github.com/infisical/api/internal/domain/platform/projects/store"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/limits"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/gocasl"
)

func init() {
	var handler *envhandler.Handler
	var gauge metric.Registration
	var logger *slog.Logger
	RegisterDomain(Domain{
		Name: "platform/projectenv",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := envservice.New(ctx, w.Logger, &envservice.Deps{
				Store: envstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) envservice.Stores {
					rows := envOtherDomainRows{conn: c, keyStore: w.Infra.KeyStore}
					return envservice.Stores{
						Environments: envstore.NewPostgres(c), Folders: rows, Approvals: rows, Usage: rows, FolderGrants: rows,
					}
				}),
				Permission: envPermission{w.Services.Platform.Permission},
				Plans:      envPlans{w},
				Locks:      envLocks{keyStore: w.Infra.KeyStore, logger: w.Logger},
			})
			handler = envhandler.New(svc, envAudit{w.Services.Platform.AuditLog}, envTelemetry{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/projects", handler.Register)
			w.Router.Route("/api/v1/workspace", handler.RegisterDeprecated)
		},
		Start: func(ctx context.Context, w *Wiring) error {
			logger = w.Logger
			cfg := w.Infra.Config
			jobs := Resolve[queue.Queue](w, ProvidedQueue)
			cleanup := envservice.NewCleanup(w.Logger, envservice.CleanupDeps{
				Environments: envstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) envservice.CleanupStores {
					st := envstore.NewPostgres(conn)
					return envservice.CleanupStores{Environments: st, Secrets: st}
				}),
				Queue: jobs, Locks: envLocks{keyStore: w.Infra.KeyStore, logger: w.Logger},
				Projects: envCleanupProjects{projectstore.NewPostgres(pgtx.PoolConn(w.Infra.DB))},
				Audit:    envAudit{w.Services.Platform.AuditLog},
			})
			if cfg.OTELTelemetryCollectionEnabled {
				meter := otel.Meter("infisical.project-env")
				discovered, err := meter.Int64ObservableGauge("infisical.project_env_cleanup.discovered",
					metric.WithDescription("Expired environments found on last discovery tick (capped at discovery batch). Sustained value at the cap = backlog remains."),
					metric.WithUnit("{environment}"))
				if err != nil {
					return err
				}
				gauge, err = meter.RegisterCallback(func(_ context.Context, observer metric.Observer) error {
					observer.ObserveInt64(discovered, cleanup.LastDiscoveryCount())
					return nil
				}, discovered)
				if err != nil {
					return err
				}
			}
			crons := Resolve[*cron.Manager](w, ProvidedCron)
			return cleanup.Register(ctx, crons, jobs, cfg.IsDailyResourceCleanUpDevelopmentMode, cfg.IsSecondaryInstance)
		},
		Stop: func(ctx context.Context) {
			if gauge != nil {
				if err := gauge.Unregister(); err != nil {
					logger.WarnContext(ctx, "Failed to unregister project environment cleanup gauge", slog.Any("error", err))
				}
			}
		},
	})
}

// envPermission checks the Environments subject of a Secret Manager project. The TS service goes
// through getSecretsPermission, which adds folder grants and service tokens; neither can change
// this answer: folder grants only carry rules scoped to a secret path, and no environment route
// accepts a service token.
type envPermission struct{ permission *permission.Service }

func (p envPermission) AssertEnvironments(ctx context.Context, actor *auth.Identity, projectID string, action envservice.Action) error {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return err
	}
	actions := map[envservice.Action]gocasl.ActionFor[project.EnvironmentsSubject]{
		envservice.ActionRead: project.EnvironmentsActionRead, envservice.ActionCreate: project.EnvironmentsActionCreate,
		envservice.ActionEdit: project.EnvironmentsActionEdit, envservice.ActionDelete: project.EnvironmentsActionDelete,
	}
	if !gocasl.Can(result.Permission.Ability, actions[action], project.EnvironmentsSubject{}) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubEnvironments).WithName("PermissionDenied")
	}
	return nil
}

type envPlans struct{ w *Wiring }

func (p envPlans) Limits(ctx context.Context, orgID uuid.UUID) (envservice.PlanLimits, error) {
	license := Resolve[*licenseservice.Service](p.w, licenseServiceName)
	return envservice.PlanLimits{
		Environments: license.GetPlan(ctx, orgID.String()).Limit(licensemodels.LimitEnvironments),
		// GetResourceLimits already caps nothing off Infisical Cloud.
		Resources: limits.ForPlan(true, envResourceLimits{license.GetResourceLimits(ctx, orgID.String())}),
	}, nil
}

type envResourceLimits struct{ limits licensemodels.ResourceLimits }

func (l envResourceLimits) ResourceLimit(limit string) (int, bool) {
	limitMax := l.limits.Max(licensemodels.ResourceLimit(limit))
	if limitMax == nil {
		return 0, false
	}
	return *limitMax, true
}

type envLocks struct {
	keyStore keystore.KeyStore
	logger   *slog.Logger
}

func (l envLocks) AcquireDeleteLock(ctx context.Context, projectID string) (func(context.Context) error, error) {
	lock, err := l.keyStore.AcquireLock(ctx, []string{keystore.PrefixProjectEnvironmentLock(projectID)}, envservice.DeleteLockTTL, nil)
	if err != nil {
		return nil, err
	}
	return func(ctx context.Context) error {
		if err := lock.Release(ctx); err != nil {
			return fmt.Errorf("releasing project environment cleanup lock: %w", err)
		}
		return nil
	}, nil
}

func (l envLocks) Acquire(ctx context.Context, projectID string) (func(context.Context), bool) {
	lock, err := l.keyStore.AcquireLock(ctx, []string{keystore.PrefixProjectEnvironmentLock(projectID)}, 5*time.Second, nil)
	if err != nil {
		return nil, false
	}
	return func(ctx context.Context) {
		// A lock that already expired has nothing to release, as in the TS service.
		if err := lock.Release(ctx); err != nil {
			l.logger.DebugContext(ctx, "releasing the project environment lock", slog.Any("error", err))
		}
	}, true
}

func (l envLocks) WaitForMarker(ctx context.Context, projectID string, set bool) error {
	return l.keyStore.WaitTillReady(ctx, keystore.WaitTillReadyOptions{
		Key: keystore.PrefixWaitUntilReadyProjectEnvironmentOperation(projectID),
		IsReady: func(value string, found bool) bool {
			if set {
				return found && value == "true"
			}
			return !found || value == "" || value == "false"
		},
		OnWait: func() { l.logger.DebugContext(ctx, "Waiting for the project environment operation to finish") },
		Delay:  500 * time.Millisecond,
	})
}

func (l envLocks) SetMarker(ctx context.Context, projectID string) error {
	return l.keyStore.SetItemWithExpiry(ctx, keystore.PrefixWaitUntilReadyProjectEnvironmentOperation(projectID),
		keystore.TTLProjectEnvironmentOperationMarker, "true")
}

func (l envLocks) ClearMarker(ctx context.Context, projectID string) error {
	_, err := l.keyStore.DeleteItem(ctx, keystore.PrefixWaitUntilReadyProjectEnvironmentOperation(projectID))
	return err
}

// envOtherDomainRows is every row of another domain an environment write touches in its own
// transaction, as the TS service does through those domains' DALs.
// TODO(port): secrets (secret_folders, folder grant version), approvals, webhooks,
// secret-rotations, secret-imports. Call their stores within the transaction once they land.
type envOtherDomainRows struct {
	conn     pgtx.Conn
	keyStore keystore.KeyStore
}

func (r envOtherDomainRows) CreateRoot(ctx context.Context, envID uuid.UUID) error {
	_, err := r.conn.Writer().Exec(ctx,
		`INSERT INTO secret_folders (name, "parentId", "envId", version) VALUES ('root', NULL, @envId, 1)`, pgx.NamedArgs{"envId": envID})
	if err != nil {
		return errutil.DatabaseErr("Create").WithErrf("envOtherDomainRows.CreateRoot: %w", err)
	}
	return nil
}

func (r envOtherDomainRows) PolicyTypeInEnvironment(ctx context.Context, envID uuid.UUID) (string, bool, error) {
	var policyType string
	err := r.conn.Writer().QueryRow(ctx, `
		SELECT p.type FROM approval_policy_secret_environments e
		JOIN approval_policies p ON p.id = e."policyId"
		WHERE e."envId" = @envId LIMIT 1`, pgx.NamedArgs{"envId": envID}).Scan(&policyType)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errutil.DatabaseErr("Find approval policy by env id").WithErrf("envOtherDomainRows.PolicyTypeInEnvironment: %w", err)
	}
	return policyType, true, nil
}

func (r envOtherDomainRows) count(ctx context.Context, op, sql string, args pgx.NamedArgs) (int, error) {
	var count int
	if err := r.conn.Writer().QueryRow(ctx, sql, args).Scan(&count); err != nil {
		return 0, errutil.DatabaseErr("%s", op).WithErrf("envOtherDomainRows: %s: %w", op, err)
	}
	return count, nil
}

func (r envOtherDomainRows) WebhooksInEnvironment(ctx context.Context, envID uuid.UUID) (int, error) {
	return r.count(ctx, "Count webhooks by environment",
		`SELECT count(id) FROM webhooks WHERE "envId" = @envId`, pgx.NamedArgs{"envId": envID})
}

func (r envOtherDomainRows) WebhooksInProject(ctx context.Context, projectID string) (int, error) {
	return r.count(ctx, "Count webhooks by project", `
		SELECT count(w.id) FROM webhooks w JOIN project_environments e ON e.id = w."envId"
		WHERE e."projectId" = @projectId AND e."deleteAfter" IS NULL`, pgx.NamedArgs{"projectId": projectID})
}

func (r envOtherDomainRows) RotationsInEnvironment(ctx context.Context, envID uuid.UUID) (int, error) {
	return r.count(ctx, "Count secret rotations by environment", `
		SELECT count(r.id) FROM secret_rotations_v2 r JOIN secret_folders f ON f.id = r."folderId"
		WHERE f."envId" = @envId`, pgx.NamedArgs{"envId": envID})
}

func (r envOtherDomainRows) RotationsInProject(ctx context.Context, projectID string) (int, error) {
	return r.count(ctx, "Count by Project - Secret Rotation V2", `
		SELECT count(DISTINCT r.id) FROM secret_rotations_v2 r
		JOIN secret_folders f ON f.id = r."folderId"
		JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
		WHERE e."projectId" = @projectId`, pgx.NamedArgs{"projectId": projectID})
}

// ImportsPastLimit ports findFolderPastLimitOnSourceRestore: for each folder that imports the
// environment, its live imports plus the ones the restore brings back.
func (r envOtherDomainRows) ImportsPastLimit(ctx context.Context, envID uuid.UUID, limitMax int) (int, bool, error) {
	const total = `count(*) FILTER (WHERE src_env."deleteAfter" IS NULL AND src_project."deleteAfter" IS NULL)
		+ count(*) FILTER (WHERE i."importEnv" = @envId)`
	var count int
	err := r.conn.Writer().QueryRow(ctx, `
		SELECT `+total+` FROM secret_imports i
		JOIN project_environments src_env ON src_env.id = i."importEnv"
		LEFT JOIN projects src_project ON src_project.id = src_env."projectId"
		WHERE (i."isReserved" = false OR i."isReserved" IS NULL) AND i."folderId" IN (
			SELECT DISTINCT si."folderId" FROM secret_imports si
			JOIN secret_folders f ON f.id = si."folderId"
			JOIN project_environments e ON e.id = f."envId"
			JOIN projects p ON p.id = e."projectId"
			WHERE e."deleteAfter" IS NULL AND p."deleteAfter" IS NULL AND si."importEnv" = @envId
				AND (si."isReserved" = false OR si."isReserved" IS NULL))
		GROUP BY i."folderId" HAVING `+total+` > @max LIMIT 1`,
		pgx.NamedArgs{"envId": envID, "max": limitMax}).Scan(&count)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, errutil.DatabaseErr("Find a folder past the import limit on restore").WithErrf("envOtherDomainRows.ImportsPastLimit: %w", err)
	}
	return count, true, nil
}

const folderGrantVersionExpiry = 2 * 24 * time.Hour

// Invalidate ports FolderGrantCache.bumpFolderVersions.
func (r envOtherDomainRows) Invalidate(ctx context.Context, projectID string) error {
	_, err := r.keyStore.PgIncrementBy(ctx, keystore.PrefixProjectFolderPermissionVersion(projectID),
		keystore.PgIncrementOptions{Incr: 1, Tx: r.conn.Writer(), Expiry: folderGrantVersionExpiry})
	return err
}

type envAudit struct{ audit *auditlog.Service }

type envCleanupProjects struct{ projects projectstore.Store }

func (p envCleanupProjects) FindProjectOrg(ctx context.Context, projectID string) (uuid.UUID, error) {
	project, err := p.projects.FindIncludingDeleted(ctx, projectID)
	if err != nil || project == nil {
		return uuid.Nil, err
	}
	return project.OrgID(), nil
}

func (a envAudit) EnvironmentHardDeleted(ctx context.Context, orgID uuid.UUID, env *envmodels.Environment) error {
	projectID := env.ProjectID()
	return a.audit.CreateAuditLog(ctx, &auditlog.CreateAuditLogDTO{
		OrgID: &orgID, ProjectID: &projectID, Actor: auditlog.PlatformActor(),
		Event: auditlog.Event{Type: auditlog.EventTypeDeleteEnvironment,
			Metadata: auditlog.DeleteEnvironmentEventMetadata{Name: env.Name(), Slug: env.Slug(), HardDelete: true}},
	})
}

func (a envAudit) record(ctx context.Context, actor *auth.Identity, env *envmodels.Environment, eventType auditlog.EventType, metadata any) {
	a.audit.Record(ctx, actor, &auditlog.RecordInput{
		ProjectID: env.ProjectID(), Event: auditlog.Event{Type: eventType, Metadata: metadata},
	})
}

func (a envAudit) EnvironmentRead(ctx context.Context, actor *auth.Identity, env *envmodels.Environment) {
	a.record(ctx, actor, env, auditlog.EventTypeGetEnvironment, auditlog.GetEnvironmentEventMetadata{ID: env.ID().String()})
}

func (a envAudit) EnvironmentCreated(ctx context.Context, actor *auth.Identity, env *envmodels.Environment) {
	a.record(ctx, actor, env, auditlog.EventTypeCreateEnvironment, auditlog.CreateEnvironmentEventMetadata{Name: env.Name(), Slug: env.Slug()})
}

func (a envAudit) EnvironmentUpdated(ctx context.Context, actor *auth.Identity, env, old *envmodels.Environment) {
	a.record(ctx, actor, env, auditlog.EventTypeUpdateEnvironment, auditlog.UpdateEnvironmentEventMetadata{
		OldName: old.Name(), OldSlug: old.Slug(), OldPos: old.Position(),
		NewName: env.Name(), NewSlug: env.Slug(), NewPos: env.Position(),
	})
}

func (a envAudit) EnvironmentDeleted(ctx context.Context, actor *auth.Identity, env *envmodels.Environment, hardDelete bool) {
	a.record(ctx, actor, env, auditlog.EventTypeDeleteEnvironment,
		auditlog.DeleteEnvironmentEventMetadata{Name: env.Name(), Slug: env.Slug(), HardDelete: hardDelete})
}

func (a envAudit) EnvironmentRestored(ctx context.Context, actor *auth.Identity, env *envmodels.Environment) {
	a.record(ctx, actor, env, auditlog.EventTypeRestoreEnvironment, auditlog.RestoreEnvironmentEventMetadata{Name: env.Name(), Slug: env.Slug()})
}

type envTelemetry struct{ w *Wiring }

func (t envTelemetry) record(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, properties map[string]any) {
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: event, DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName, Properties: properties,
	})
}

func (t envTelemetry) EnvironmentCreated(ctx context.Context, actor *auth.Identity, env *envmodels.Environment) {
	t.record(ctx, actor, telemetrymodels.EventEnvironmentCreated, map[string]any{
		"projectId": env.ProjectID(), "environmentName": env.Name(), "environmentSlug": env.Slug(),
	})
}

func (t envTelemetry) EnvironmentUpdated(ctx context.Context, actor *auth.Identity, env *envmodels.Environment) {
	t.record(ctx, actor, telemetrymodels.EventEnvironmentUpdated, map[string]any{"environmentId": env.ID().String(), "projectId": env.ProjectID()})
}

func (t envTelemetry) EnvironmentDeleted(ctx context.Context, actor *auth.Identity, env *envmodels.Environment) {
	t.record(ctx, actor, telemetrymodels.EventEnvironmentDeleted, map[string]any{"environmentId": env.ID().String(), "projectId": env.ProjectID()})
}
