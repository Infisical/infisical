package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (p *slackPostgres) Create(ctx context.Context, message *models.SlackMessage) error {
	r := message.Record()
	_, err := exec(ctx, p.conn.Writer(), `INSERT INTO alert_slack_messages (id,"orgId","alertId","alertChannelId",
 "workflowIntegrationId","slackChannelId","messageTs","resourceType","targetId","encryptedMessage","detachedEncryptedConfig","detachedProjectId")
 VALUES (@id,@org,@alert,@channel,@integration,@slack,@ts,@kind,@target,@message,@detachedConfig,@detachedProject)`,
		pgx.NamedArgs{"id": r.ID, "org": r.OrgID, "alert": r.AlertID, "channel": r.AlertChannelID, "integration": r.WorkflowIntegrationID,
			"slack": r.SlackChannelID, "ts": r.MessageTS, "kind": r.ResourceType, "target": r.TargetID, "message": r.EncryptedMessage,
			"detachedConfig": r.DetachedEncryptedConfig, "detachedProject": r.DetachedProjectID})
	return err
}
func scanMessage(row pgx.CollectableRow) (MessageWithSource, error) {
	var r models.SlackMessageRecord
	var s MessageSource
	var alert, channel *bool
	err := row.Scan(&r.ID, &r.OrgID, &r.AlertID, &r.AlertChannelID, &r.WorkflowIntegrationID, &r.SlackChannelID, &r.MessageTS,
		&r.ResourceType, &r.TargetID, &r.EncryptedMessage, &r.DetachedEncryptedConfig, &r.DetachedProjectID, &r.CreatedAt,
		&alert, &channel, &s.IsMember, &s.ChannelEncryptedConfig, &s.ChannelProjectID)
	if err != nil {
		return MessageWithSource{}, err
	}
	out := MessageWithSource{Message: models.RestoreSlackMessage(&r)}
	if alert != nil && channel != nil && s.ChannelEncryptedConfig != nil {
		s.AlertEnabled = *alert
		s.ChannelEnabled = *channel
		out.Source = &s
	}
	return out, nil
}
func (p *slackPostgres) ListByTargets(ctx context.Context, org, kind string, ids []string, source pgtx.ReadFrom) ([]MessageWithSource, error) {
	return collect(ctx, p.conn.Reader(source), `SELECT m.id::text,m."orgId"::text,m."alertId"::text,m."alertChannelId"::text,
 m."workflowIntegrationId"::text,m."slackChannelId",m."messageTs",m."resourceType",m."targetId",m."encryptedMessage",
 m."detachedEncryptedConfig",m."detachedProjectId",m."createdAt",a.enabled,c.enabled,cm.id IS NOT NULL,c."encryptedConfig",c."projectId"
 FROM alert_slack_messages m LEFT JOIN alerts a ON a.id=m."alertId" LEFT JOIN alert_channels c ON c.id=m."alertChannelId"
 LEFT JOIN alert_channel_memberships cm ON cm."alertId"=m."alertId" AND cm."channelId"=m."alertChannelId"
 WHERE m."orgId"=@org AND m."resourceType"=@kind AND m."targetId"=ANY(@ids::text[]) ORDER BY m."createdAt",m.id`,
		pgx.NamedArgs{"org": org, "kind": kind, "ids": ids}, scanMessage)
}
func (p *slackPostgres) DeleteByID(ctx context.Context, id string) error {
	_, err := exec(ctx, p.conn.Writer(), `DELETE FROM alert_slack_messages WHERE id=@id`, pgx.NamedArgs{"id": id})
	return err
}
func (p *slackPostgres) DetachFromAlerts(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	q := p.conn.Writer()
	args := pgx.NamedArgs{"ids": ids}
	if _, err := exec(ctx, q, `DELETE FROM alert_slack_messages m WHERE m."alertId"=ANY(@ids::uuid[]) AND NOT EXISTS (
 SELECT 1 FROM alerts a JOIN alert_channels c ON c.id=m."alertChannelId"
 JOIN alert_channel_memberships cm ON cm."alertId"=a.id AND cm."channelId"=c.id
 WHERE a.id=m."alertId" AND a.enabled AND c.enabled)`, args); err != nil {
		return err
	}
	_, err := exec(ctx, q, `UPDATE alert_slack_messages m SET "alertId"=NULL,"alertChannelId"=NULL,
 "detachedEncryptedConfig"=c."encryptedConfig","detachedProjectId"=c."projectId" FROM alert_channels c
 WHERE c.id=m."alertChannelId" AND m."alertId"=ANY(@ids::uuid[])`, args)
	return err
}
func (p *slackPostgres) DeleteCreatedBefore(ctx context.Context, before time.Time) (int, error) {
	return exec(ctx, p.conn.Writer(), `DELETE FROM alert_slack_messages WHERE "createdAt"<@before`, pgx.NamedArgs{"before": before})
}
