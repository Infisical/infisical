package server

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	alerthandler "github.com/infisical/api/internal/domain/platform/alerting/handler"
	alertmodels "github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/senders"
	alertservice "github.com/infisical/api/internal/domain/platform/alerting/service"
	alertstore "github.com/infisical/api/internal/domain/platform/alerting/store"
	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	eventservice "github.com/infisical/api/internal/domain/platform/events/service"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	workflowmodels "github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	workflowservice "github.com/infisical/api/internal/domain/platform/workflowintegration/service"
	workflowstore "github.com/infisical/api/internal/domain/platform/workflowintegration/store"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/platform/slackwebhook"
)

const (
	AlertingServiceName        = "platform/alerting"
	AlertingRegistryName       = AlertingServiceName + "/providers"
	AlertingOutboxConsumerName = AlertingServiceName + "/outbox"
)

func init() {
	var dispatch *alertservice.Dispatch
	var registrationErr error
	RegisterDomain(Domain{
		Name: AlertingServiceName,
		Build: func(_ context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			conn := pgtx.PoolConn(w.Infra.DB)
			directory := alertDirectory{conn}
			registry := alertservice.NewRegistry()
			chat := alertChat{w}
			messages := new(alertMessageRecorder)
			access := alertSlack{w}
			svc := alertservice.New(w.Logger, &alertservice.Deps{
				Stores: alertstore.NewPostgres(conn), Tx: pgtx.NewRunner(w.Infra.DB, alertstore.NewPostgres),
				Registry: registry, Projects: directory, Slack: access, Ciphers: alertCiphers{w}, Limits: alertLimits{w},
				Principals: directory, Users: directory, ProjectRecipients: directory, Domains: directory, Grouping: access,
				Cooldown: alertstore.NewChannelTestCooldown(w.Infra.KeyStore), SiteURL: cfg.SiteURL,
				Senders: senders.New(senders.Options{
					Logger: w.Logger, Policy: egress.Policy{AllowInternal: cfg.AllowInternalIPConnections || cfg.AlertWebhookAllowInternalIP || cfg.IsDevelopmentMode},
					Cloud: cfg.IsCloud, AllowHTTP: cfg.AlertWebhookAllowHTTP, Chat: chat, Slack: access, Messages: messages, Notifications: alertMail{w},
				}),
			})
			resolution := alertservice.NewResolution(svc, chat)
			messages.Resolution = resolution
			jobs := alertJobs{w}
			dispatch = alertservice.NewDispatch(alertservice.DispatchDeps{Alerts: svc, Queue: jobs, Resolution: resolution, Retry: jobs})
			Provide(w, AlertingServiceName, svc)
			Provide(w, AlertingRegistryName, registry)
			Provide(w, AlertingOutboxConsumerName, eventservice.Consumer(alertOutbox{alertservice.EventConsumerName, alertservice.NewEventConsumer(dispatch)}))
			Provide(w, reminderAlertLifecycleName, reminderLifecycle{alerts: svc, directory: directory})
			return nil
		},
		Mount: func(w *Wiring) {
			svc := Resolve[*alertservice.Service](w, AlertingServiceName)
			h := alerthandler.New(svc, svc, svc, alertRecorder{w, svc})
			w.Router.Route("/api/v1/alerts", h.Register)
			h.RegisterSlack(w.Router)
			outbox := Resolve[*eventservice.Service](w, ProvidedEvents)
			registrationErr = outbox.RegisterConsumer(Resolve[eventservice.Consumer](w, AlertingOutboxConsumerName))
			if registrationErr == nil {
				resolution := alertservice.NewResolution(svc, alertChat{w})
				registrationErr = outbox.RegisterConsumer(alertOutbox{alertservice.ResolutionConsumerName, alertservice.NewResolutionConsumer(resolution)})
			}
		},
		Start: func(_ context.Context, w *Wiring) error {
			if registrationErr != nil {
				return registrationErr
			}
			Resolve[*alertservice.Registry](w, AlertingRegistryName).Seal()
			q := Resolve[queue.Queue](w, ProvidedQueue)
			if err := q.StartWorker(queue.QueueAlertDispatch, func(ctx context.Context, job *queue.Job) error {
				var input alertDispatchJob
				if err := job.Decode(&input); err != nil {
					return err
				}
				if input.AlertID == "" {
					return errutil.BadRequest("Alert ID is required")
				}
				_, err := dispatch.RunJob(ctx, input.AlertID, input.ScheduledAt)
				return err
			}, queue.WorkerOptions{Concurrency: 5}); err != nil {
				return err
			}
			cfg := w.Infra.Config
			pattern := "0 0 * * *"
			if cfg.IsDevelopmentMode {
				pattern = "*/5 * * * *"
			}
			return Resolve[*cron.Manager](w, ProvidedCron).Register(cron.Job{
				Name: cron.JobDailyAlertProcessing, Pattern: pattern, Disabled: cfg.IsSecondaryInstance, RunHashTTL: 24 * time.Hour, Handler: dispatch.RunDaily,
			})
		},
	})
}

type alertMessageRecorder struct{ *alertservice.Resolution }

type alertDispatchJob struct {
	AlertID     string    `json:"alertId"`
	ScheduledAt time.Time `json:"scheduledAt,omitempty"`
}
type alertJobs struct{ w *Wiring }

func (j alertJobs) Enqueue(ctx context.Context, id string, at time.Time) error {
	return Resolve[queue.Queue](j.w, ProvidedQueue).Enqueue(ctx, queue.QueueAlertDispatch, queue.JobAlertDispatch,
		alertDispatchJob{AlertID: id, ScheduledAt: at}, queue.JobOptions{JobID: "alert-dispatch-" + id, Attempts: 1})
}
func (j alertJobs) EnqueueResolution(ctx context.Context, scope alertmodels.Scope, kind string, ids []string) error {
	return Resolve[*eventservice.Service](j.w, ProvidedEvents).Emit(ctx, []eventmodels.Input{{
		ID: uuid.New(), Type: alertservice.ResolutionRetryEvent, Data: map[string]any{"orgId": scope.OrgID, "projectId": scope.ProjectID, "resourceType": kind, "targetIds": ids},
	}})
}

type alertConsumer interface {
	SubscribesTo(string) bool
	Handle(context.Context, []alertservice.OutboxEvent) []alertservice.EventResult
}
type alertOutbox struct {
	name     string
	consumer alertConsumer
}

func (a alertOutbox) Name() string                  { return a.name }
func (a alertOutbox) SubscribesTo(kind string) bool { return a.consumer.SubscribesTo(kind) }
func (a alertOutbox) ValidateData(_ string, raw json.RawMessage) error {
	return alertservice.ValidateEventData(raw)
}
func (a alertOutbox) Handle(ctx context.Context, events []eventservice.Event) ([]eventmodels.Result, error) {
	inputs := make([]alertservice.OutboxEvent, 0, len(events))
	for _, e := range events {
		inputs = append(inputs, alertservice.OutboxEvent{ID: e.ID.String(), Type: e.Type, Time: e.Time, Data: e.Data, FinalAttempt: e.IsFinalAttempt})
	}
	out := make([]eventmodels.Result, 0, len(inputs))
	for _, r := range a.consumer.Handle(ctx, inputs) {
		id, err := uuid.Parse(r.ID)
		if err != nil {
			return nil, err
		}
		out = append(out, eventmodels.Result{EventID: id, Status: eventmodels.ResultStatus(r.Status), Error: r.Error})
	}
	return out, nil
}

type alertCiphers struct{ w *Wiring }
type alertJSONCipher struct{ pair *kmsmodels.CipherPair }

func (c alertCiphers) ForScope(ctx context.Context, scope alertmodels.Scope) (alertservice.Cipher, error) {
	keys := Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys)
	var pair *kmsmodels.CipherPair
	var err error
	if scope.ProjectID != nil {
		pair, err = keys.ProjectCipher(ctx, *scope.ProjectID)
	} else {
		org, parseErr := uuid.Parse(scope.OrgID)
		if parseErr != nil {
			return nil, errutil.BadRequest("Invalid organization ID")
		}
		pair, err = keys.OrganizationCipher(ctx, org)
	}
	if err != nil {
		return nil, err
	}
	return alertJSONCipher{pair}, nil
}
func (c alertJSONCipher) Encrypt(config alertservice.Config) ([]byte, error) {
	b, err := json.Marshal(config)
	if err != nil {
		return nil, err
	}
	return c.pair.Encrypt(b)
}
func (c alertJSONCipher) Decrypt(b []byte) (alertservice.Config, error) {
	plain, err := c.pair.Decrypt(b)
	if err != nil {
		return nil, err
	}
	var config alertservice.Config
	err = json.Unmarshal(plain, &config)
	return config, err
}

type alertLimits struct{ w *Wiring }

func (l alertLimits) AlertsPerScope(ctx context.Context, org string) (*int, error) {
	return workflowSlackLimits(l).GetResourceLimits(ctx, org).Max(license.ResourceAlertsPerScope), nil
}

type alertSlack struct{ w *Wiring }

func (a alertSlack) AssertCanRead(ctx context.Context, actor *auth.Identity, id string) error {
	_, err := Resolve[*workflowservice.SlackIntegration](a.w, SlackIntegrationServiceName).AssertCanRead(ctx, actor, id)
	return err
}
func (a alertSlack) AssertMayUseSlack(ctx context.Context, actor *auth.Identity) error {
	return (workflowOrgPermission{a.w.Services.Platform.Permission}).AssertSettings(ctx, actor, workflowservice.SettingsRead, "")
}
func (a alertSlack) SlackExists(ctx context.Context, org, id string) (bool, error) {
	st := workflowstore.NewPostgres(pgtx.PoolConn(a.w.Infra.DB))
	integration, err := st.FindByID(ctx, id, pgtx.Primary)
	return integration != nil && integration.BelongsTo(org, workflowmodels.ProviderSlack), err
}
func (a alertSlack) AssertMayGroupRecipients(ctx context.Context, actor *auth.Identity, groups bool) error {
	perms := a.w.Services.Platform.Permission
	if err := assertOrgRole(ctx, perms, actor, "read", "member"); err != nil {
		return err
	}
	if groups {
		return assertOrgRole(ctx, perms, actor, "read", "groups")
	}
	return nil
}

type alertChat struct{ w *Wiring }

func alertSlackMessage(p slackwebhook.Payload) workflowmodels.ChatMessage {
	msg := workflowmodels.SlackMessage{Text: p.Text, Blocks: make([]any, 0, len(p.Blocks)), Attachments: make([]any, 0, len(p.Attachments))}
	for _, b := range p.Blocks {
		msg.Blocks = append(msg.Blocks, b)
	}
	for _, a := range p.Attachments {
		msg.Attachments = append(msg.Attachments, a)
	}
	return workflowmodels.NewSlackMessage(msg)
}
func (a alertChat) PostSlack(ctx context.Context, org, id string, channels []string, p slackwebhook.Payload) (bool, []senders.SlackOutcome, error) {
	res, err := Resolve[*workflowservice.ChatDelivery](a.w, ChatDeliveryServiceName).Post(ctx, workflowservice.PostChatInput{
		IntegrationRef: workflowservice.IntegrationRef{OrgID: org, IntegrationID: id}, ChannelIDs: channels, Message: alertSlackMessage(p),
	})
	out := make([]senders.SlackOutcome, 0, len(res.Channels))
	for _, c := range res.Channels {
		item := senders.SlackOutcome{ChannelID: c.ChannelID, Delivered: c.Delivered}
		if c.Message != nil {
			item.MessageID = c.Message.MessageID
		}
		if c.Refusal != nil {
			item.Failure = string(c.Refusal.Failure)
			item.ProviderError = c.Refusal.ProviderError
		}
		out = append(out, item)
	}
	return res.IntegrationMissing, out, err
}
func (a alertChat) PostTeams(ctx context.Context, org, id, team string, channels []string, card map[string]any) (alertservice.SendResult, error) {
	res, err := Resolve[*workflowservice.ChatDelivery](a.w, ChatDeliveryServiceName).Post(ctx, workflowservice.PostChatInput{
		IntegrationRef: workflowservice.IntegrationRef{OrgID: org, IntegrationID: id}, ChannelIDs: channels, TeamID: team, Message: workflowmodels.NewMicrosoftTeamsMessage(card),
	})
	if res.IntegrationMissing {
		return alertservice.SendResult{Error: "Microsoft Teams integration not found"}, err
	}
	var out alertservice.SendResult
	for _, c := range res.Channels {
		out.Success = out.Success || c.Delivered
		if c.Refusal != nil && out.Error == "" {
			out.Error = c.Refusal.ProviderError
			if out.Error == "" {
				out.Error = string(c.Refusal.Failure)
			}
		}
	}
	return out, err
}
func (a alertChat) UpdateSlack(ctx context.Context, org, id, channel, message string, p slackwebhook.Payload) (alertservice.SlackUpdateResult, error) {
	res, err := Resolve[*workflowservice.ChatDelivery](a.w, ChatDeliveryServiceName).Update(ctx, workflowservice.UpdateChatInput{
		IntegrationRef: workflowservice.IntegrationRef{OrgID: org, IntegrationID: id}, ChannelID: channel, MessageID: message, Message: alertSlackMessage(p),
	})
	if res.Refusal == nil {
		return alertservice.SlackUpdateResult{}, err
	}
	return alertservice.SlackUpdateResult{Error: res.Refusal.ProviderError, Retry: res.Refusal.Failure == workflowmodels.ChatPostUnreachable || res.Refusal.Failure == workflowmodels.ChatPostRateLimited || res.Refusal.Failure == workflowmodels.ChatPostOther}, err
}

type alertMail struct{ w *Wiring }

func (a alertMail) SendAlertNotification(ctx context.Context, addresses []string, subject string, p alertservice.Payload) ([]string, error) {
	const maxItems = 50
	res, err := Resolve[mail.Mailer](a.w, Mailer).SendMail(ctx, mail.Message{
		Template: mail.TemplateAlertNotification, SubjectLine: subject, Recipients: addresses,
		Substitutions: map[string]any{"resourceKind": p.ResourceKind, "eventLabel": p.EventLabel, "severity": p.Severity, "summary": p.Summary,
			"description": p.Alert.Description, "viewUrl": p.Alert.ViewURL, "items": p.Items[:min(maxItems, len(p.Items))], "remainingCount": max(0, len(p.Items)-maxItems)},
	})
	return res.Rejected, err
}

type alertRecorder struct {
	w   *Wiring
	svc *alertservice.Service
}

func (a alertRecorder) Audit(ctx context.Context, actor *auth.Identity, project *string, kind string, metadata map[string]any) error {
	input := &audit.RecordInput{Event: audit.Event{Type: audit.EventType(kind), Metadata: metadata}}
	if project != nil {
		input.ProjectID = *project
	}
	a.w.Services.Platform.AuditLog.Record(ctx, actor, input)
	return nil
}
func (a alertRecorder) AlertTelemetry(ctx context.Context, actor *auth.Identity, action alertservice.TelemetryAction, v *alertservice.AlertView) {
	entry := a.svc.GetTelemetryEvent(action, v.AlertRecord)
	if entry != nil {
		Resolve[*telemetryservice.Service](a.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
			Name: telemetrymodels.Event(entry.Event), DistinctID: telemetryservice.DistinctID(actor), OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName, Properties: entry.Properties,
		})
	}
}

// TODO(port): access-control, projects, organizations, user-accounts. Resolve their scope and directory reads once available.
type alertDirectory struct{ conn pgtx.Conn }

func (d alertDirectory) ListLiveProjectIDs(ctx context.Context, ids []string, source pgtx.ReadFrom) (map[string]bool, error) {
	rows, err := d.conn.Reader(source).Query(ctx, `SELECT id FROM projects WHERE id=ANY(@ids) AND "deleteAfter" IS NULL`, pgx.NamedArgs{"ids": ids})
	return alertDirectorySet(rows, err)
}
func alertDirectoryStrings(rows pgx.Rows, err error) ([]string, error) {
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load Alerting scope data").WithErr(err)
	}
	result, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load Alerting scope data").WithErr(err)
	}
	return result, nil
}
func alertDirectorySet(rows pgx.Rows, err error) (map[string]bool, error) {
	ids, err := alertDirectoryStrings(rows, err)
	if err != nil {
		return nil, err
	}
	out := make(map[string]bool, len(ids))
	for _, id := range ids {
		out[id] = true
	}
	return out, nil
}
func (d alertDirectory) ListVerifiedDomains(ctx context.Context, org string, source pgtx.ReadFrom) ([]string, error) {
	return alertDirectoryStrings(d.conn.Reader(source).Query(ctx, `SELECT domain FROM email_domains WHERE "orgId"=@org AND status='verified'`, pgx.NamedArgs{"org": org}))
}
func (d alertDirectory) FindPrincipalsInScope(ctx context.Context, scope alertmodels.Scope, users, groups []string, source pgtx.ReadFrom) (alertservice.PrincipalMatches, error) {
	matches := alertservice.PrincipalMatches{}
	q := d.conn.Reader(source)
	rows, err := q.Query(ctx, `
  SELECT u.id::text FROM users u
  JOIN memberships om ON om."actorUserId"=u.id AND om."scopeOrgId"=@org AND om.scope='organization'
  WHERE u.id::text=ANY(@users) AND NOT u."isGhost" AND om."isActive" AND om.status='accepted'
  AND (@project::varchar IS NULL OR EXISTS(
    SELECT 1 FROM memberships pm WHERE pm.scope='project' AND pm."scopeOrgId"=@org AND pm."scopeProjectId"=@project
    AND (pm."actorUserId"=u.id OR EXISTS (
      SELECT 1 FROM user_group_membership g WHERE g."groupId"=pm."actorGroupId" AND g."userId"=u.id
    ))
  ))`, pgx.NamedArgs{"org": scope.OrgID, "project": scope.ProjectID, "users": users})
	matches.Users, err = alertDirectorySet(rows, err)
	if err != nil {
		return matches, err
	}
	rows, err = q.Query(ctx, `
  SELECT g.id::text FROM groups g WHERE g.id::text=ANY(@groups)
  AND ((@project::varchar IS NULL AND g."orgId"=@org) OR EXISTS(
   SELECT 1 FROM memberships m WHERE m."actorGroupId"=g.id AND m."scopeOrgId"=@org
   AND m.scope='project' AND m."scopeProjectId"=@project))`, pgx.NamedArgs{"org": scope.OrgID, "project": scope.ProjectID, "groups": groups})
	matches.Groups, err = alertDirectorySet(rows, err)
	return matches, err
}
func (d alertDirectory) ListUsers(ctx context.Context, ids []string, source pgtx.ReadFrom) ([]alertservice.User, error) {
	rows, err := d.conn.Reader(source).Query(ctx, `SELECT id::text,COALESCE(email,''),COALESCE("firstName",''),"isGhost",COALESCE("isAccepted",false)
 FROM users WHERE id::text=ANY(@ids)`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load alert recipients").WithErr(err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[alertservice.User])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load alert recipients").WithErr(err)
	}
	return out, nil
}
func (d alertDirectory) ListGroupUsers(ctx context.Context, ids []string, source pgtx.ReadFrom) (map[string][]string, error) {
	rows, err := d.conn.Reader(source).Query(ctx, `SELECT "groupId"::text,"userId"::text FROM user_group_membership
 WHERE "groupId"::text=ANY(@ids) ORDER BY "createdAt",id`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load alert recipient groups").WithErr(err)
	}
	defer rows.Close()
	out := make(map[string][]string, len(ids))
	for rows.Next() {
		var group, user string
		if err := rows.Scan(&group, &user); err != nil {
			return nil, errutil.DatabaseErr("Failed to load alert recipient groups").WithErr(err)
		}
		out[group] = append(out[group], user)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to load alert recipient groups").WithErr(err)
	}
	return out, nil
}
func (d alertDirectory) ListProjectUsers(ctx context.Context, scope alertmodels.Scope, members, admins bool) ([]string, []string, error) {
	rows, err := d.conn.Reader(pgtx.Primary).Query(ctx, `
  SELECT COALESCE(m."actorUserId",g."userId")::text,bool_or(m."actorUserId" IS NOT NULL AND r.role='admin' AND (
   NOT r."isTemporary" OR now() BETWEEN r."temporaryAccessStartTime" AND r."temporaryAccessEndTime"))
  FROM memberships m LEFT JOIN user_group_membership g ON g."groupId"=m."actorGroupId"
  JOIN membership_roles r ON r."membershipId"=m.id
  WHERE m.scope='project' AND m."scopeOrgId"=@org AND m."scopeProjectId"=@project
   AND COALESCE(m."actorUserId",g."userId") IS NOT NULL GROUP BY COALESCE(m."actorUserId",g."userId")`,
		pgx.NamedArgs{"org": scope.OrgID, "project": scope.ProjectID})
	if err != nil {
		return nil, nil, errutil.DatabaseErr("Failed to load project alert recipients").WithErr(err)
	}
	defer rows.Close()
	var memberIDs, adminIDs []string
	for rows.Next() {
		var id string
		var admin *bool
		if err := rows.Scan(&id, &admin); err != nil {
			return nil, nil, errutil.DatabaseErr("Failed to load project alert recipients").WithErr(err)
		}
		if members {
			memberIDs = append(memberIDs, id)
		}
		if admins && admin != nil && *admin {
			adminIDs = append(adminIDs, id)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, nil, errutil.DatabaseErr("Failed to load project alert recipients").WithErr(err)
	}
	return memberIDs, adminIDs, nil
}
func (d alertDirectory) AcceptedOrgUsers(ctx context.Context, org string, users []alertservice.User) (map[string]bool, error) {
	ids := make([]string, 0, len(users))
	accepted := make([]string, 0, len(users))
	for _, u := range users {
		if !u.Ghost {
			ids = append(ids, u.ID)
			if u.Accepted {
				accepted = append(accepted, u.ID)
			}
		}
	}
	return alertDirectorySet(d.conn.Reader(pgtx.Primary).Query(ctx, `
 WITH org_members AS (SELECT * FROM memberships WHERE scope='organization' AND "scopeOrgId"=@org)
 SELECT "actorUserId"::text FROM org_members WHERE "isActive" AND status='accepted' AND "actorUserId"::text=ANY(@ids)
 UNION
 SELECT g."userId"::text FROM org_members m JOIN user_group_membership g ON g."groupId"=m."actorGroupId"
 WHERE m."isActive" AND g."userId"::text=ANY(@accepted)
 AND NOT EXISTS (SELECT 1 FROM org_members own WHERE own."actorUserId"=g."userId")`,
		pgx.NamedArgs{"org": org, "ids": ids, "accepted": accepted}))
}
