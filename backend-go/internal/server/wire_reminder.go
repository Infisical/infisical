package server

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	eventservice "github.com/infisical/api/internal/domain/platform/events/service"
	reminderhandler "github.com/infisical/api/internal/domain/platform/reminder/handler"
	remindermodels "github.com/infisical/api/internal/domain/platform/reminder/models"
	reminderservice "github.com/infisical/api/internal/domain/platform/reminder/service"
	reminderstore "github.com/infisical/api/internal/domain/platform/reminder/store"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const reminderServiceName = "platform/reminder"
const reminderProviderName = reminderServiceName + "/alert-provider"
const reminderAlertLifecycleName = "platform/alerting/reminder-lifecycle"
const reminderSecretsPermissionName = "secretsmanager/secrets/reminder-permission"

func init() {
	var h *reminderhandler.Handler
	var svc *reminderservice.Service
	RegisterDomain(Domain{
		Name: reminderServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			conn := pgtx.PoolConn(db)
			secrets := reminderSecrets{conn}
			permissions := reminderPermission{w, conn}
			svc = reminderservice.New(ctx, w.Logger, &reminderservice.Deps{
				Store: reminderstore.NewPostgres(conn), Tx: pgtx.NewRunner(db, reminderstore.NewPostgres),
				Secrets: secrets, Permission: permissions, Alerts: reminderAlerts{w, conn}, Resources: reminderAlerts{w, conn},
				Events: reminderEvents{w}, Cache: secretCache{db: db, keyStore: w.Infra.KeyStore},
			})
			Provide(w, reminderServiceName, svc)
			Provide(w, reminderProviderName, reminderservice.NewAlertProvider(secrets, permissions, w.Infra.Config.SiteURL))
			h = reminderhandler.New(svc, reminderRecorder{w})
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/reminders/secrets", h.Register) },
		Start: func(_ context.Context, w *Wiring) error {
			return Resolve[*cron.Manager](w, ProvidedCron).Register(cron.Job{
				Name: cron.JobDailyReminders, Pattern: "0 0 * * *", RunHashTTL: 3 * 24 * time.Hour,
				Handler: func(ctx context.Context) error {
					if _, ok := provided[reminderservice.Alerts](w, reminderAlertLifecycleName); !ok {
						return errutil.NotImplemented("Secret reminder delivery requires Alerting")
					}
					if err := svc.Dispatch(ctx, time.Now()); err != nil {
						return err
					}
					if err := svc.ReapOrphans(ctx); err != nil {
						w.Logger.ErrorContext(ctx, "cron[daily-reminders]: failed to reap orphaned reminder alerts", "error", err)
					}
					return nil
				},
			})
		},
	})
}

// TODO(port): secrets. Use the scoped secret descriptor service when available.
type reminderSecrets struct{ conn pgtx.Conn }

func (r reminderSecrets) FindSecret(ctx context.Context, id string, source pgtx.ReadFrom) (*reminderservice.Secret, error) {
	if !reminderUUID(id) {
		return nil, nil
	}
	q := r.conn.Reader(source)
	var s reminderservice.Secret
	var names []string
	var folderVisible, tooDeep bool
	err := q.QueryRow(ctx, `
 WITH RECURSIVE lineage AS (
  SELECT f.id, f.name, f."parentId", f."envId", 0 AS depth
  FROM secrets_v2 s JOIN secret_folders f ON f.id=s."folderId" WHERE s.id=@id
  UNION ALL
  SELECT f.id,f.name,f."parentId",f."envId",l.depth+1
  FROM lineage l JOIN secret_folders f ON f.id=l."parentId" AND f."envId"=l."envId" WHERE l.depth<21
 )
 SELECT s.id::text, COALESCE(p."orgId"::text,''), COALESCE(p.id,''), s."folderId"::text, s.key, s.type,
        COALESCE(e.slug,''), COALESCE(e.name,''), e.id IS NOT NULL AND e."deleteAfter" IS NULL,
        e.id IS NOT NULL AND e."deleteAfter" IS NULL AND p.id IS NOT NULL AND p."deleteAfter" IS NULL,
        ARRAY(SELECT t.slug FROM secret_v2_tag_junction j JOIN secret_tags t ON t.id=j."secret_tagsId" WHERE j."secrets_v2Id"=s.id),
        ARRAY(SELECT name FROM lineage WHERE "parentId" IS NOT NULL ORDER BY depth DESC),
        EXISTS(SELECT 1 FROM lineage WHERE depth>20)
 FROM secrets_v2 s LEFT JOIN secret_folders f ON f.id=s."folderId"
 LEFT JOIN project_environments e ON e.id=f."envId" LEFT JOIN projects p ON p.id=e."projectId"
 WHERE s.id=@id`, pgx.NamedArgs{"id": id}).Scan(&s.ID, &s.OrgID, &s.ProjectID, &s.FolderID, &s.Key, &s.Type,
		&s.Environment, &s.EnvironmentName, &folderVisible, &s.Active, &s.Tags, &names, &tooDeep)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load secret reminder location").WithErr(err)
	}
	if tooDeep {
		return nil, errutil.InternalServer("Maximum folder depth of 20 exceeded")
	}
	if folderVisible {
		s.Path = "/" + strings.Join(names, "/")
	}
	return &s, nil
}

func reminderUUID(id string) bool {
	return uuid.Validate(id) == nil
}

// TODO(port): secrets. The project permission service does not evaluate folder grants.
type reminderPermission struct {
	w    *Wiring
	conn pgtx.Conn
}

func (p reminderPermission) AssertSecret(ctx context.Context, actor *auth.Identity, s *reminderservice.Secret, edit bool) error {
	if checker, ok := provided[reminderservice.Permission](p.w, reminderSecretsPermissionName); ok {
		return checker.AssertSecret(ctx, actor, s, edit)
	}
	result, err := p.w.Services.Platform.Permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ProjectID: s.ProjectID, ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return err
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
			pgx.NamedArgs{"project": s.ProjectID, "actor": actor.ActorID, "isUser": actor.Actor == auth.ActorTypeUser}).Scan(&hasFolderGrants)
		if err != nil {
			return errutil.DatabaseErr("Failed to check secret folder grants").WithErr(err)
		}
		if hasFolderGrants {
			return errutil.NotImplemented("Secret reminder permissions with folder grants require Secrets")
		}
	}
	fields := map[string]any{"environment": s.Environment, "secretPath": s.Path, "secretName": s.Key, "secretTags": s.Tags}
	action := project.SecretActionDescribeSecret
	if edit {
		action = project.SecretActionEdit
	} else if result.Permission.Rules.Can(project.SecretActionDescribeAndReadValue.Name(), project.SubSecrets, fields) {
		return nil
	}
	return result.Permission.Rules.Assert(action.Name(), project.SubSecrets, fields)
}

// TODO(port): alerting. Alert writes must use the lifecycle service to keep channel config and dispatch state coherent.
type reminderAlerts struct {
	w    *Wiring
	conn pgtx.Conn
}

func (a reminderAlerts) ResourceIDs(ctx context.Context, after string, limit int) ([]string, error) {
	if alerts, ok := provided[reminderservice.AlertResources](a.w, reminderAlertLifecycleName); ok {
		return alerts.ResourceIDs(ctx, after, limit)
	}
	return nil, errutil.NotImplemented("Reaping secret reminder alerts requires Alerting")
}
func (a reminderAlerts) Transfer(ctx context.Context, tx *pgtx.Tx, move reminderservice.Move, copyAlert bool) error {
	if alerts, ok := provided[reminderservice.AlertResources](a.w, reminderAlertLifecycleName); ok {
		return alerts.Transfer(ctx, tx, move, copyAlert)
	}
	return errutil.NotImplemented("Transferring secret reminder alerts requires Alerting")
}
func (a reminderAlerts) FilterUsers(ctx context.Context, org, project string, ids []string) ([]string, error) {
	if alerts, ok := provided[reminderservice.AlertResources](a.w, reminderAlertLifecycleName); ok {
		return alerts.FilterUsers(ctx, org, project, ids)
	}
	return nil, errutil.NotImplemented("Resolving secret reminder recipients requires Alerting")
}
func (a reminderAlerts) Prepare(ctx context.Context, actor *auth.Identity, in reminderservice.AlertInput) (reminderservice.PreparedAlert, error) {
	if alerts, ok := provided[reminderservice.Alerts](a.w, reminderAlertLifecycleName); ok {
		return alerts.Prepare(ctx, actor, in)
	}
	return nil, errutil.NotImplemented("Creating secret reminders requires Alerting")
}
func (a reminderAlerts) Delete(ctx context.Context, tx *pgtx.Tx, ids []string) error {
	if alerts, ok := provided[reminderservice.Alerts](a.w, reminderAlertLifecycleName); ok {
		return alerts.Delete(ctx, tx, ids)
	}
	return errutil.NotImplemented("Deleting secret reminder alerts requires Alerting")
}
func (a reminderAlerts) Recipients(ctx context.Context, ids []string) (map[string][]string, error) {
	if alerts, ok := provided[reminderservice.Alerts](a.w, reminderAlertLifecycleName); ok {
		return alerts.Recipients(ctx, ids)
	}
	result := map[string][]string{}
	if len(ids) == 0 {
		return result, nil
	}
	rows, err := a.conn.Reader(pgtx.Replica).Query(ctx, `
 SELECT a."resourceId",r."principalId" FROM alerts a
 JOIN alert_channel_memberships m ON m."alertId"=a.id
 JOIN alert_channels c ON c.id=m."channelId"
 JOIN alert_channel_recipients r ON r."channelId"=c.id
 WHERE a."resourceType"=@kind AND a."resourceId"=ANY(@ids::varchar[])
 AND c."channelType"='email' AND r."principalType"='user'`, pgx.NamedArgs{"kind": remindermodels.ResourceType, "ids": ids})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load reminder recipients").WithErr(err)
	}
	defer rows.Close()
	for rows.Next() {
		var resource, principal string
		if err := rows.Scan(&resource, &principal); err != nil {
			return nil, errutil.DatabaseErr("Failed to load reminder recipients").WithErr(err)
		}
		result[resource] = append(result[resource], principal)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to load reminder recipients").WithErr(err)
	}
	return result, nil
}

type reminderEvents struct{ w *Wiring }

func (e reminderEvents) EmitDue(ctx context.Context, tx *pgtx.Tx, in reminderservice.Event) error {
	return Resolve[*eventservice.Service](e.w, ProvidedEvents).EmitIn(ctx, tx, []eventmodels.Input{{
		ID: uuid.New(), Type: remindermodels.DueEvent, Data: map[string]any{
			"orgId": in.OrgID, "projectId": in.ProjectID, "resourceType": remindermodels.ResourceType, "resourceId": in.SecretID,
			"targetIds": []string{in.SecretID}, "note": in.Note, "repeatDays": in.RepeatDays, "occurrenceDate": in.OccurrenceDate,
		},
	}})
}

type reminderRecorder struct{ w *Wiring }

func (r reminderRecorder) Audit(ctx context.Context, actor *auth.Identity, kind audit.EventType, metadata map[string]any) {
	r.w.Services.Platform.AuditLog.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{Type: kind, Metadata: metadata}})
}
func (r reminderRecorder) Created(ctx context.Context, actor *auth.Identity, props map[string]any) {
	Resolve[*telemetryservice.Service](r.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.EventSecretReminderCreated, DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName, Properties: props,
	})
}
