package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	auditlogservice "github.com/infisical/api/internal/domain/platform/auditlog/service"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/clients"
	streamhandler "github.com/infisical/api/internal/domain/platform/auditlogstream/handler"
	streammodels "github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	streamservice "github.com/infisical/api/internal/domain/platform/auditlogstream/service"
	streamstore "github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	"github.com/infisical/api/internal/ee/services/license"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/services/kms"
)

// Administration of audit log streams and their delivery: the flush worker and the outbox sweeps.
// The fan-out of stored audit logs into the outbox is auditLogStreamConsumers, which the audit log
// ingestion takes.
func init() {
	var handler *streamhandler.Handler
	RegisterDomain(Domain{
		Name: "platform/auditlogstream",
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			conn := pgtx.PoolConn(w.Infra.DB)
			http := clients.NewHTTP(egress.Policy{
				AllowInternal: cfg.AuditLogStreamAllowInternalIP || cfg.AllowInternalIPConnections || cfg.IsDevelopmentMode,
			})
			clientConfig := clients.Config{SiteURL: cfg.SiteURL, NodeEnv: string(cfg.NodeEnv)}
			azure, cribl, custom := clients.NewAzure(http), clients.NewCribl(http), clients.NewCustom(http)
			datadog, splunk, sumoLogic := clients.NewDatadog(http, clientConfig), clients.NewSplunk(http, clientConfig), clients.NewSumoLogic(http)

			streams := streamservice.New(ctx, w.Logger, &streamservice.Deps{
				Tx:    pgtx.NewRunner(w.Infra.DB, streamstore.NewPostgres),
				Store: streamstore.NewPostgres(conn),
				Providers: map[streammodels.Provider]streamservice.Provider{
					streammodels.ProviderAzure: azure, streammodels.ProviderCribl: cribl, streammodels.ProviderCustom: custom,
					streammodels.ProviderDatadog: datadog, streammodels.ProviderSplunk: splunk, streammodels.ProviderSumoLogic: sumoLogic,
				},
				Cipher:   streamCredentialCipher{kms: w.Services.Platform.KMS},
				Plan:     streamPlan{license: w.Infra.License},
				Access:   streamAccess{org: orgAuditLogRules{permission: w.Services.Platform.Permission}},
				Activity: pamStreamActivityPolicy{conn: conn},
			})
			handler = streamhandler.New(streams, map[streammodels.Provider]streamhandler.Sanitizer{
				streammodels.ProviderAzure: azure, streammodels.ProviderCribl: cribl, streammodels.ProviderCustom: custom,
				streammodels.ProviderDatadog: datadog, streammodels.ProviderSplunk: splunk, streammodels.ProviderSumoLogic: sumoLogic,
			}, w.Services.Platform.AuditLog)
			if w.Infra.Queue == nil {
				w.Logger.WarnContext(ctx, "audit-log: no queue, so this pod delivers no audit logs to streams")
				return nil
			}
			delivery := streamservice.NewDelivery(w.Logger, &streamservice.DeliveryDeps{
				Streams: streamstore.NewPostgres(conn),
				Outbox:  streamstore.NewDeliveryPostgres(conn),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) streamservice.DeliveryStores {
					return streamservice.DeliveryStores{Streams: streamstore.NewPostgres(c), Outbox: streamstore.NewDeliveryPostgres(c)}
				}),
				Senders: map[streammodels.Provider]streamservice.Sender{
					streammodels.ProviderAzure: azure, streammodels.ProviderCribl: cribl, streammodels.ProviderCustom: custom,
					streammodels.ProviderDatadog: datadog, streammodels.ProviderSplunk: splunk, streammodels.ProviderSumoLogic: sumoLogic,
				},
				Cipher:   streamCredentialCipher{kms: w.Services.Platform.KMS},
				Activity: pamSessionActivityEvents{},
				Alerts:   streamFailureAlerts{logger: w.Logger},
				Flush:    newStreamFlushQueue(w),
			})
			queue.RegisterHandler(w.Infra.Queue, taskStreamFlush, func(ctx context.Context, job streamservice.FlushJob) error {
				return delivery.RunFlushJob(ctx, job)
			})
			// TS runs both as leased crons, one pod per tick. Here every pod ticks: the sweeps claim
			// with SKIP LOCKED and delete in bounded batches, so overlapping runs are safe.
			go runEvery(ctx, streamservice.StaleClaimSweepInterval, func(ctx context.Context) {
				if err := delivery.SweepStaleClaims(ctx); err != nil {
					w.Logger.ErrorContext(ctx, "audit-log-stream-outbox: stale claim sweep failed", slog.Any("error", err))
				}
			})
			go runEvery(ctx, streamservice.CleanupInterval, delivery.RunCleanup)
			return nil
		},
		Mount: func(w *Wiring) { handler.Register(w.Router, "/api/v1/audit-log-streams") },
	})
}

// The task keeps the TS job name, but the Go queue is asynq, not BullMQ: TS pods and Go pods each
// flush only what they enqueued themselves. Rows are shared, so either side's stale claim sweeper
// wakes a stream the other left overdue.
var taskStreamFlush = queue.NewTask[streamservice.FlushJob]("audit-log-stream-flush")

// auditLogStreamConsumers is what the audit log ingestion hands each stored batch to.
func auditLogStreamConsumers(w *Wiring) []auditlogservice.Consumer {
	if !w.Infra.Config.AuditLogStreamsEnabled || w.Infra.Queue == nil {
		return nil
	}
	conn := pgtx.PoolConn(w.Infra.DB)
	return []auditlogservice.Consumer{streamservice.NewEvents(&streamservice.EventsDeps{
		Streams:  streamstore.NewPostgres(conn),
		Tx:       pgtx.NewRunner(w.Infra.DB, streamstore.NewDeliveryPostgres),
		Projects: streamProjectTypes{conn: conn},
		Flush:    newStreamFlushQueue(w),
	})}
}

func newStreamFlushQueue(w *Wiring) *streamservice.FlushQueue {
	return streamservice.NewFlushQueue(w.Logger, streamFlushDebounce{keys: w.Infra.KeyStore}, streamFlushEnqueuer{queue: w.Infra.Queue})
}

type streamFlushDebounce struct{ keys keystore.KeyStore }

// The key is shared with TS pods, so one flush is queued per stream and window across both.
func (d streamFlushDebounce) Claim(ctx context.Context, streamID uuid.UUID, window time.Duration) (bool, error) {
	return d.keys.SetItemWithExpiryNX(ctx, "audit-log-stream:"+streamID.String()+":flush-debounce", window, "1")
}

type streamFlushEnqueuer struct{ queue *queue.Service }

// One attempt: retry state lives on the outbox rows, not the job.
func (e streamFlushEnqueuer) EnqueueFlush(ctx context.Context, job streamservice.FlushJob, delay time.Duration) error {
	return queue.Enqueue(ctx, e.queue, taskStreamFlush, job, queue.WithProcessIn(delay), queue.WithMaxRetry(0))
}

// TODO(port): projects - read straight from the projects table until the projects unit provides
// the lookup. Projects scheduled for deletion are included: their logs were written while live.
type streamProjectTypes struct{ conn pgtx.Conn }

func (p streamProjectTypes) ProjectTypesByID(ctx context.Context, projectIDs []string) (map[string]string, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id, type FROM projects WHERE id = ANY(@ids)`, pgx.NamedArgs{"ids": projectIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load project types").WithErrf("streamProjectTypes.ProjectTypesByID: %w", err)
	}
	defer rows.Close()
	types := make(map[string]string, len(projectIDs))
	for rows.Next() {
		var id, projectType string
		if err := rows.Scan(&id, &projectType); err != nil {
			return nil, errutil.DatabaseErr("Failed to load project types").WithErrf("streamProjectTypes.ProjectTypesByID: scan: %w", err)
		}
		types[id] = projectType
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to load project types").WithErrf("streamProjectTypes.ProjectTypesByID: rows: %w", err)
	}
	return types, nil
}

// pamSessionActivityEvents decides what a stream receives of PAM session activity.
//
// TODO(port): pam - this is PamSessionActivityEvent.forStream, kept here until the PAM unit
// provides it. Nothing in the Go backend produces these events yet; TS pods do.
type pamSessionActivityEvents struct{}

const (
	pamActivityEventPrefix   = "pam-session-activity-"
	pamActivityEventOutput   = "pam-session-activity-output"
	pamActivityEventResponse = "pam-session-activity-response"
)

func (pamSessionActivityEvents) IsActivityEvent(payload json.RawMessage) bool {
	var event struct {
		EventType string `json:"eventType"`
	}
	return json.Unmarshal(payload, &event) == nil && strings.HasPrefix(event.EventType, pamActivityEventPrefix)
}

// Results and bodies go only to streams that include output. An event that cannot be read is
// withheld rather than sent unfiltered.
func (pamSessionActivityEvents) PrepareForDelivery(payload json.RawMessage, option *streammodels.SessionActivityOption) (json.RawMessage, bool) {
	if option == nil {
		return nil, false
	}
	if option.IncludeOutput {
		return payload, true
	}
	var event map[string]json.RawMessage
	if err := json.Unmarshal(payload, &event); err != nil {
		return nil, false
	}
	var eventType string
	if err := json.Unmarshal(event["eventType"], &eventType); err != nil {
		return nil, false
	}
	if eventType == pamActivityEventOutput || eventType == pamActivityEventResponse {
		return nil, false
	}
	var metadata map[string]json.RawMessage
	if err := json.Unmarshal(event["eventMetadata"], &metadata); err != nil || metadata == nil {
		return payload, err == nil
	}
	_, hasOutput := metadata["output"]
	_, hasBody := metadata["body"]
	if !hasOutput && !hasBody {
		return payload, true
	}
	delete(metadata, "output")
	delete(metadata, "body")
	stripped, err := json.Marshal(metadata)
	if err != nil {
		return nil, false
	}
	event["eventMetadata"] = stripped
	prepared, err := json.Marshal(event)
	if err != nil {
		return nil, false
	}
	return prepared, true
}

// streamFailureAlerts only logs a stream that started dropping events.
//
// TODO(port): events - TS emits audit-log.stream.delivery-failed (resource type audit-log.stream,
// targetIds [streamId]) through the event outbox in the drop's transaction, and Alerting consumes
// it. Neither is in the Go backend, so no alert is sent; the stream's failing state is still stored.
type streamFailureAlerts struct{ logger *slog.Logger }

func (a streamFailureAlerts) EmitDeliveryFailed(ctx context.Context, _ *pgtx.Tx, alert *streamservice.DeliveryFailed) error {
	a.logger.ErrorContext(ctx, "audit-log-stream-outbox: stream started dropping events; no alert is sent from the Go backend",
		slog.String("streamId", alert.StreamID.String()), slog.String("orgId", alert.OrgID.String()), slog.String("provider", alert.Provider),
		slog.String("errorMessage", alert.ErrorMessage), slog.Int("droppedCount", alert.DroppedCount), slog.Time("failingSince", alert.FailingSince))
	return nil
}

// streamCredentialCipher seals credentials as JSON under the organization's data key.
type streamCredentialCipher struct{ kms *kms.Service }

func (c streamCredentialCipher) Encrypt(ctx context.Context, orgID uuid.UUID, credentials json.RawMessage) ([]byte, error) {
	pair, err := c.kms.CreateCipherPairWithOrgDataKey(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return pair.Encrypt(credentials)
}

func (c streamCredentialCipher) Decrypt(ctx context.Context, orgID uuid.UUID, encrypted []byte) (json.RawMessage, error) {
	pair, err := c.kms.CreateCipherPairWithOrgDataKey(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return pair.Decrypt(encrypted)
}

type streamPlan struct{ license *license.Service }

func (p streamPlan) StreamPlan(ctx context.Context, orgID uuid.UUID) (*streamservice.Plan, error) {
	plan, err := p.license.GetPlan(ctx, orgID.String())
	if err != nil {
		return nil, err
	}
	return &streamservice.Plan{IncludesStreams: plan.AuditLogStreams, Limit: plan.AuditLogStreamLimit}, nil
}

type streamAccess struct{ org orgAuditLogRules }

func (a streamAccess) AssertStreams(ctx context.Context, actor *auth.Identity, action streamservice.Action) error {
	return a.org.assert(ctx, actor, string(action), "audit-log-streams")
}

// pamStreamActivityPolicy lets only admins of the organization's newest live PAM project route PAM
// session activity to a stream.
//
// TODO(port): pam - this is PAM's stream activity policy, read straight from the project and
// membership tables until the PAM unit provides it.
type pamStreamActivityPolicy struct{ conn pgtx.Conn }

func (p pamStreamActivityPolicy) AssertCanConfigure(ctx context.Context, actor *auth.Identity) error {
	actorColumn, groupTable, groupActorColumn := `"actorUserId"`, "user_group_membership", `"userId"`
	if actor.Actor == auth.ActorTypeIdentity {
		actorColumn, groupTable, groupActorColumn = `"actorIdentityId"`, "identity_group_membership", `"identityId"`
	}
	var isAdmin bool
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM memberships m
			INNER JOIN membership_roles r ON r."membershipId" = m.id
			WHERE m.scope = 'project' AND r.role = 'admin'
			  AND m."scopeProjectId" = (
			        SELECT id FROM projects WHERE "orgId" = @orgID AND type = 'pam' AND "deleteAfter" IS NULL
			        ORDER BY "createdAt" DESC LIMIT 1)
			  AND (m.`+actorColumn+` = @actorID OR m."actorGroupId" IN (
			        SELECT g."groupId" FROM `+groupTable+` g WHERE g.`+groupActorColumn+` = @actorID))
			  AND (r."isTemporary" IS NOT TRUE OR r."temporaryAccessEndTime" > now()))`,
		pgx.NamedArgs{"orgID": actor.OrgID, "actorID": actor.ActorID}).Scan(&isAdmin)
	if err != nil {
		return errutil.DatabaseErr("Failed to load PAM project permissions").WithErrf("pamStreamActivityPolicy: %w", err)
	}
	if !isAdmin {
		return errutil.Forbidden("Only PAM product admins can send PAM session activity to a log stream or change a stream that sends it. Ask a PAM admin to make this change.")
	}
	return nil
}
