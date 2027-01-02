package server

import (
	"context"
	"encoding/json"
	"log/slog"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/clients"
	streamhandler "github.com/infisical/api/internal/domain/platform/auditlogstream/handler"
	streammodels "github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	streamservice "github.com/infisical/api/internal/domain/platform/auditlogstream/service"
	streamstore "github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	"github.com/infisical/api/internal/ee/services/license"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/services/kms"
)

// Administration of audit log streams. Delivery (the outbox, the flush queue and the ingestion
// consumer) is not ported, so a stream created here is stored but receives nothing from Go pods.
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
				Access:   streamAccess{org: orgAuditLogRules{conn: conn}},
				Activity: pamStreamActivityPolicy{conn: conn},
			})
			handler = streamhandler.New(streams, map[streammodels.Provider]streamhandler.Sanitizer{
				streammodels.ProviderAzure: azure, streammodels.ProviderCribl: cribl, streammodels.ProviderCustom: custom,
				streammodels.ProviderDatadog: datadog, streammodels.ProviderSplunk: splunk, streammodels.ProviderSumoLogic: sumoLogic,
			}, w.Services.Platform.AuditLog)
			w.Logger.WarnContext(ctx, "audit-log: log stream delivery is not implemented in the Go backend; this pod delivers no audit logs to streams",
				slog.String("todo", "port audit-log stream delivery"))
			return nil
		},
		Mount: func(w *Wiring) { handler.Register(w.Router, "/api/v1/audit-log-streams") },
	})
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
