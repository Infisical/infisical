package server

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	alertmodels "github.com/infisical/api/internal/domain/platform/alerting/models"
	alertservice "github.com/infisical/api/internal/domain/platform/alerting/service"
	alertstore "github.com/infisical/api/internal/domain/platform/alerting/store"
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
	var svc *reminderservice.Service
	var providerErr error
	RegisterDomain(Domain{
		Name: reminderServiceName,
		Mount: func(w *Wiring) {
			db := w.Infra.DB
			conn := pgtx.PoolConn(db)
			secrets := reminderSecrets{conn}
			permissions := reminderPermission{w, conn}
			lifecycle := Resolve[reminderLifecycle](w, reminderAlertLifecycleName)
			lifecycle.secrets = pgtx.NewRunner(db, func(c pgtx.Conn) reminderSecrets { return reminderSecrets{c} })
			provider := reminderservice.NewAlertProvider(secrets, permissions, w.Infra.Config.SiteURL)
			registry := Resolve[*alertservice.Registry](w, AlertingRegistryName)
			providerErr = registry.Register(secretReminderProvider(provider))
			if providerErr == nil && !Resolve[eventservice.Consumer](w, AlertingOutboxConsumerName).SubscribesTo(remindermodels.DueEvent) {
				providerErr = errors.New("Alerting consumer is not subscribed to secret reminder events")
			}
			svc = reminderservice.New(context.Background(), w.Logger, &reminderservice.Deps{
				Store: reminderstore.NewPostgres(conn), Tx: pgtx.NewRunner(db, reminderstore.NewPostgres),
				Secrets: secrets, Permission: permissions, Alerts: lifecycle, Resources: lifecycle,
				Events: reminderEvents{w}, Cache: secretCache{db: db, keyStore: w.Infra.KeyStore},
			})
			Provide(w, reminderServiceName, svc)
			Provide(w, reminderProviderName, provider)
			w.Router.Route("/api/v1/reminders/secrets", reminderhandler.New(svc, reminderRecorder{w}).Register)
		},
		Start: func(_ context.Context, w *Wiring) error {
			if providerErr != nil {
				return providerErr
			}
			return Resolve[*cron.Manager](w, ProvidedCron).Register(cron.Job{
				Name: cron.JobDailyReminders, Pattern: "0 0 * * *", RunHashTTL: 3 * 24 * time.Hour,
				Handler: func(ctx context.Context) error {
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

type reminderLifecycle struct {
	alerts    *alertservice.Service
	directory alertDirectory
	secrets   pgtx.Runner[reminderSecrets]
}

func (a reminderLifecycle) ResourceIDs(ctx context.Context, after string, limit int) ([]string, error) {
	var cursor *string
	if after != "" {
		cursor = &after
	}
	return a.alerts.ListResourceIDs(ctx, remindermodels.ResourceType, cursor, limit)
}
func (a reminderLifecycle) Transfer(ctx context.Context, tx *pgtx.Tx, move reminderservice.Move, copyAlert bool) error {
	if !copyAlert {
		return a.alerts.MoveToResource(ctx, tx, remindermodels.ResourceType, move.FromSecretID, move.ToSecretID)
	}
	return a.secrets.Within(tx).Run(ctx, func(ctx context.Context, reader reminderSecrets, tx *pgtx.Tx) error {
		dest, err := reader.FindSecret(ctx, move.ToSecretID, pgtx.Primary)
		if err != nil {
			return err
		}
		if dest == nil {
			return errutil.NotFound("Secret with ID '%s' not found", move.ToSecretID)
		}
		return a.alerts.CopyToResource(ctx, tx, remindermodels.ResourceType, dest.ProjectID, move.FromSecretID, move.ToSecretID)
	})
}
func (a reminderLifecycle) FilterUsers(ctx context.Context, org, project string, ids []string) ([]string, error) {
	if len(ids) == 0 {
		return []string{}, nil
	}
	matches, err := a.directory.FindPrincipalsInScope(ctx, alertmodels.Scope{OrgID: org, ProjectID: &project}, ids, nil, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	result := make([]string, 0, len(ids))
	for _, id := range ids {
		if matches.Users[id] {
			result = append(result, id)
		}
	}
	return result, nil
}

type preparedReminderAlert struct {
	svc   *alertservice.Service
	alert *alertservice.PreparedAlert
}

func (p preparedReminderAlert) Apply(ctx context.Context, tx *pgtx.Tx) error {
	return p.svc.ApplyPrepared(ctx, tx, p.alert)
}

type reminderAlertChannel struct {
	ID         string                  `json:"id"`
	Name       string                  `json:"name"`
	Type       alertmodels.ChannelType `json:"channelType"`
	Enabled    *bool                   `json:"enabled"`
	Config     alertservice.Config     `json:"config"`
	Recipients []struct {
		ID   string                    `json:"principalId"`
		Type alertmodels.PrincipalType `json:"principalType"`
	} `json:"recipients"`
}

func (a reminderLifecycle) Prepare(ctx context.Context, actor *auth.Identity, in reminderservice.AlertInput) (reminderservice.PreparedAlert, error) {
	input := alertservice.CreateInput{Name: "Secret reminder", ResourceType: remindermodels.ResourceType, EventType: remindermodels.DueEvent, ResourceID: &in.Secret.ID, ProjectID: &in.Secret.ProjectID}
	var replacement *alertservice.RecipientReplacement
	if in.Channels == nil {
		rows := make([]alertmodels.Recipient, 0, max(1, len(in.Recipients)))
		for _, id := range in.Recipients {
			rows = append(rows, alertmodels.Recipient{ID: id, Type: alertmodels.PrincipalUser})
		}
		if in.ProjectMembers {
			rows = append(rows, alertmodels.Recipient{ID: in.Secret.ProjectID, Type: alertmodels.PrincipalProjectMembers})
		}
		replacement = &alertservice.RecipientReplacement{Type: alertmodels.ChannelEmail, Recipients: rows}
	} else {
		input.Channels = make([]alertservice.ChannelInput, 0, len(in.Channels))
		for i, raw := range in.Channels {
			var c reminderAlertChannel
			if err := json.Unmarshal(raw, &c); err != nil {
				return nil, errutil.Invalid("Invalid channel", "channels", i)
			}
			channel := alertservice.ChannelInput{ID: c.ID, Name: &c.Name, Type: c.Type, Config: c.Config, Enabled: c.Enabled}
			if c.Recipients != nil {
				channel.Recipients = make([]alertmodels.Recipient, 0, len(c.Recipients))
				for _, r := range c.Recipients {
					channel.Recipients = append(channel.Recipients, alertmodels.Recipient{ID: r.ID, Type: r.Type})
				}
			}
			input.Channels = append(input.Channels, channel)
		}
	}
	prepared, err := a.alerts.PrepareForResource(ctx, actor, input, replacement)
	if err != nil {
		return nil, err
	}
	return preparedReminderAlert{a.alerts, prepared}, nil
}
func (a reminderLifecycle) Delete(ctx context.Context, tx *pgtx.Tx, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := a.alerts.DeleteForResources(ctx, tx, alertstore.Selector{ResourceType: remindermodels.ResourceType, ResourceIDs: ids})
	return err
}
func (a reminderLifecycle) Recipients(ctx context.Context, ids []string) (map[string][]string, error) {
	result := map[string][]string{}
	if len(ids) == 0 {
		return result, nil
	}
	rows, err := a.alerts.ListRecipientsForResources(ctx, alertstore.ResourceRecipients{
		ResourceType: remindermodels.ResourceType, ResourceIDs: ids, ChannelType: alertmodels.ChannelEmail, PrincipalType: alertmodels.PrincipalUser,
	})
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		result[r.ResourceID] = append(result[r.ResourceID], r.PrincipalID)
	}
	return result, nil
}

func secretReminderProvider(p *reminderservice.AlertProvider) *alertservice.Provider {
	return &alertservice.Provider{
		ResourceType: remindermodels.ResourceType,
		Events: []alertservice.Event{{Key: remindermodels.DueEvent, Trigger: alertmodels.TriggerEvent, ParseCondition: func(raw json.RawMessage) (json.RawMessage, error) {
			if len(raw) == 0 || string(raw) == "null" {
				return json.RawMessage("null"), nil
			}
			var object map[string]json.RawMessage
			if err := json.Unmarshal(raw, &object); err != nil {
				return nil, err
			}
			if object == nil {
				return json.RawMessage("null"), nil
			}
			return json.RawMessage("{}"), nil
		}}},
		AssertPermission: func(ctx context.Context, actor *auth.Identity, action alertmodels.PermissionAction, scope alertservice.ResourceScope) error {
			return p.AssertPermission(ctx, actor, scope.OrgID, reminderScopeID(scope.ProjectID), reminderScopeID(scope.ResourceID), action != alertmodels.PermissionRead)
		},
		AssertResourceInScope: func(ctx context.Context, scope alertservice.ResourceScope) error {
			return p.AssertResourceInScope(ctx, scope.OrgID, reminderScopeID(scope.ProjectID), reminderScopeID(scope.ResourceID))
		},
		ResourceNames:   p.ResourceNames,
		RecipientPolicy: alertservice.RecipientPolicy{AllowProjectAdmins: true}, ExemptFromScopeAlertLimit: true,
		FindEventTargets: func(ctx context.Context, q alertservice.TargetQuery) ([]alertservice.Target, error) {
			targets, err := p.FindTargets(ctx, q.Alert.EventType, q.Alert.OrgID, reminderScopeID(q.Alert.ProjectID), q.TargetIDs, q.Data)
			if err != nil {
				return nil, err
			}
			out := make([]alertservice.Target, 0, len(targets))
			for _, t := range targets {
				item := p.BuildPayload([]reminderservice.Target{t})
				fields := make([]alertservice.TargetField, 0, len(item.Items[0].Fields))
				for _, f := range item.Items[0].Fields {
					fields = append(fields, alertservice.TargetField{Label: f.Label, Value: f.Value})
				}
				out = append(out, alertservice.Target{ID: t.ID(), Title: t.Secret.Key, Fields: fields, Summary: item.Summary})
			}
			return out, nil
		},
		BuildPayload: func(ctx context.Context, r alertmodels.AlertRecord, targets []alertservice.Target) (alertservice.Payload, error) {
			data := p.BuildPayload(nil)
			alert := alertservice.PayloadAlert{ID: r.ID, Name: r.Name, OrgID: r.OrgID, ProjectID: r.ProjectID, ResourceType: r.ResourceType}
			if len(targets) > 0 {
				data.Summary = targets[0].Summary
				for _, field := range targets[0].Fields {
					if field.Label == "Schedule" {
						alert.Condition = field.Value
						break
					}
				}
			}
			items := make([]alertservice.Target, 0, len(targets))
			for _, t := range targets {
				t.Summary = ""
				items = append(items, t)
			}
			url, err := p.ViewURL(ctx, r.OrgID, reminderScopeID(r.ProjectID), reminderScopeID(r.ResourceID))
			if err != nil {
				return alertservice.Payload{}, err
			}
			alert.ViewURL = url
			return alertservice.Payload{Alert: alert, EventKey: data.EventKey, EventLabel: data.EventLabel, WebhookType: data.WebhookType, ResourceKind: data.ResourceKind, ResourceOwnerKind: data.ResourceOwnerKind, Severity: data.Severity, Summary: data.Summary, Items: items}, nil
		},
	}
}
func reminderScopeID(id *string) string {
	if id == nil {
		return ""
	}
	return *id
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
