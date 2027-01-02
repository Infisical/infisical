package server

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	auditloghandler "github.com/infisical/api/internal/domain/platform/auditlog/handler"
	auditlogmodels "github.com/infisical/api/internal/domain/platform/auditlog/models"
	auditlogservice "github.com/infisical/api/internal/domain/platform/auditlog/service"
	auditlogstore "github.com/infisical/api/internal/domain/platform/auditlog/store"
	settingshandler "github.com/infisical/api/internal/domain/platform/auditlogsettings/handler"
	settingsservice "github.com/infisical/api/internal/domain/platform/auditlogsettings/service"
	settingsstore "github.com/infisical/api/internal/domain/platform/auditlogsettings/store"
	"github.com/infisical/api/internal/ee/services/license"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/gocasl"
)

const (
	// The TypeScript backend drains on the same 5s schedule (audit-log-clickhouse-batch).
	auditLogDrainInterval = 5 * time.Second
	// daily-audit-log-cleanup runs at 03:30 UTC.
	auditLogPruneHour, auditLogPruneMinute = 3, 30
	// request_timeout of the TypeScript ClickHouse client.
	clickHouseRequestTimeout = 30 * time.Second
)

func init() {
	var (
		logsHandler     *auditloghandler.Handler
		settingsHandler *settingshandler.Handler
	)
	RegisterDomain(Domain{
		Name: "platform/auditlog",
		Build: func(ctx context.Context, w *Wiring) error {
			logger := w.Logger
			access := auditLogAccess{permission: w.Services.Platform.Permission, org: orgAuditLogRules{permission: w.Services.Platform.Permission}}
			plan := auditLogPlan{license: w.Infra.License}
			recorder := w.Services.Platform.AuditLog

			settingsRunner := pgtx.NewRunner(w.Infra.DB, settingsstore.NewPostgres)
			settingsHandler = settingshandler.New(settingsservice.New(ctx, logger, &settingsservice.Deps{
				Store:      settingsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Runner:     settingsRunner,
				Cache:      w.Infra.KeyStore,
				Permission: access,
				Plan:       plan,
			}), recorder)
			cfg := w.Infra.Config
			storesInClickHouse := cfg.ClickhouseAuditLogEnabled && cfg.ClickhouseURL != ""
			postgresLogs := auditlogstore.NewPostgres(pgtx.PoolConn(w.Infra.DB))
			runner := pgtx.NewRunner(w.Infra.DB, auditlogstore.NewPostgres)
			// TODO(port): instance-config - DISABLE_POSTGRES_AUDIT_LOG_STORAGE can be overridden by an
			// instance admin at runtime; until that is ported only the environment value is read.
			postgresStorageDisabled := func(context.Context) bool { return cfg.DisableAuditLogStorage }

			var reader auditlogstore.Reader = postgresLogs
			var writer auditlogstore.Writer = transactionalLogWriter{runner: runner}
			backend := auditlogmodels.BackendPostgres
			storageDisabled := postgresStorageDisabled
			if storesInClickHouse {
				insertSettings, err := auditlogstore.ParseClickHouseSettings(cfg.ClickhouseAuditLogInsertSettings)
				if err != nil {
					return err
				}
				// The operator's own ClickHouse server, often on a private network.
				clickHouse, err := auditlogstore.NewClickHouse(logger, &http.Client{Timeout: clickHouseRequestTimeout}, auditlogstore.ClickHouseConfig{
					URL: cfg.ClickhouseURL, TableName: cfg.ClickhouseAuditLogTableName, InsertSettings: insertSettings,
				})
				if err != nil {
					return err
				}
				reader, writer, backend = clickHouse, clickHouse, auditlogmodels.BackendClickHouse
				// DISABLE_POSTGRES_AUDIT_LOG_STORAGE only turns off Postgres storage.
				storageDisabled = func(context.Context) bool { return false }
			}
			logsHandler = auditloghandler.New(
				auditlogservice.NewQuery(&auditlogservice.QueryDeps{Logs: reader, Access: access, Plan: plan}),
				auditlogservice.NewStorage(logger, &auditlogservice.StorageDeps{
					Logs: postgresLogs, Access: access, StoresInClickHouse: storesInClickHouse,
					GenerationDisabled: cfg.DisableAuditLogGeneration, StorageDisabled: postgresStorageDisabled,
				}),
				recorder)

			retention := auditlogservice.NewRetention(logger, runner)
			go runDaily(ctx, auditLogPruneHour, auditLogPruneMinute, func(ctx context.Context) {
				retention.PruneExpired(ctx, time.Now())
			})

			ingestion := auditlogservice.NewIngestion(logger, &auditlogservice.IngestionDeps{
				Buffer:          auditlog.NewBuffer(logger, w.Infra.Redis),
				Logs:            writer,
				Backend:         backend,
				StorageDisabled: storageDisabled,
				Consumers:       auditLogStreamConsumers(w),
			})
			go runEvery(ctx, auditLogDrainInterval, func(ctx context.Context) {
				if err := ingestion.Drain(ctx); err != nil {
					logger.ErrorContext(ctx, "audit-log: drain failed", slog.Any("error", err))
				}
			})
			return nil
		},
		Mount: func(w *Wiring) {
			settingsHandler.RegisterOrganization(w.Router, "/api/v1/organization")
			logsHandler.RegisterOrganization(w.Router, "/api/v1/organization")
			settingsHandler.RegisterProject(w.Router, "/api/v1/projects")
			logsHandler.RegisterDeprecatedProject(w.Router, "/api/v1/workspace")
		},
	})
}

// transactionalLogWriter stores a batch in one Postgres transaction.
type transactionalLogWriter struct {
	runner pgtx.Runner[auditlogstore.Store]
}

func (w transactionalLogWriter) InsertBatch(ctx context.Context, logs []*auditlogmodels.Log) error {
	return w.runner.Run(ctx, func(ctx context.Context, logStore auditlogstore.Store, _ *pgtx.Tx) error {
		return logStore.InsertBatch(ctx, logs)
	})
}

var auditLogsActionEdit = gocasl.DefineAction[project.AuditLogsSubject]("edit")

// auditLogAccess asserts access to the AuditLogs subject.
type auditLogAccess struct {
	permission *permission.Service
	org        orgAuditLogRules
}

func (a auditLogAccess) AssertOrg(ctx context.Context, actor *auth.Identity, action settingsservice.Action) error {
	return a.org.assert(ctx, actor, string(action), orgSubjectAuditLogs)
}

func (a auditLogAccess) AssertOrgRead(ctx context.Context, actor *auth.Identity) error {
	return a.AssertOrg(ctx, actor, settingsservice.ActionRead)
}

func (a auditLogAccess) AssertProject(ctx context.Context, actor *auth.Identity, projectID string, action settingsservice.Action) error {
	result, err := a.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return err
	}
	casl := project.AuditLogsActionRead
	if action == settingsservice.ActionEdit {
		casl = auditLogsActionEdit
	}
	if !gocasl.Can(result.Permission.Ability, casl, project.AuditLogsSubject{}) {
		refusal := errutil.Forbidden("You are not allowed to %s on %s", action, project.SubAuditLogs).WithName("PermissionDenied")
		return auditlog.Denied(refusal, auditlog.Denial{Action: string(action), Subject: string(project.SubAuditLogs)})
	}
	return nil
}

func (a auditLogAccess) AssertProjectRead(ctx context.Context, actor *auth.Identity, projectID string) error {
	return a.AssertProject(ctx, actor, projectID, settingsservice.ActionRead)
}

type auditLogPlan struct{ license *license.Service }

func (p auditLogPlan) IncludesAuditLogs(ctx context.Context, orgID string) (bool, error) {
	plan, err := p.license.GetPlan(ctx, orgID)
	if err != nil {
		return false, err
	}
	return plan.AuditLogs, nil
}

// runEvery calls work on an interval until ctx, the server's lifetime, ends. Runs never overlap.
func runEvery(ctx context.Context, interval time.Duration, work func(ctx context.Context)) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			work(ctx)
		}
	}
}

// runDaily calls work at hour:minute UTC every day until ctx ends.
func runDaily(ctx context.Context, hour, minute int, work func(ctx context.Context)) {
	for {
		now := time.Now().UTC()
		next := time.Date(now.Year(), now.Month(), now.Day(), hour, minute, 0, 0, time.UTC)
		if !next.After(now) {
			next = next.Add(24 * time.Hour)
		}
		timer := time.NewTimer(next.Sub(now))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			work(ctx)
		}
	}
}
