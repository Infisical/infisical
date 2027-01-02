package store

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const channelColumns = `c.id::text,c."orgId"::text,c."projectId",c."createdByActorId"::text,c."createdByActorType",c.name,
 c."channelType",c."encryptedConfig",c."workflowIntegrationId"::text,c.enabled,c."createdAt",c."updatedAt"`
const channelSelect = `SELECT ` + channelColumns + `,
 ARRAY(SELECT r."principalType" FROM alert_channel_recipients r WHERE r."channelId"=c.id ORDER BY r."principalType",r."principalId"),
 ARRAY(SELECT r."principalId" FROM alert_channel_recipients r WHERE r."channelId"=c.id ORDER BY r."principalType",r."principalId")
 FROM alert_channels c`
const channelOrder = ` ORDER BY c."createdAt",c.id`

func scanChannel(row pgx.Row) (*models.Channel, error) {
	var r models.ChannelRecord
	var types []models.PrincipalType
	var ids []string
	err := row.Scan(&r.ID, &r.OrgID, &r.ProjectID, &r.ActorID, &r.ActorType, &r.Name, &r.Type, &r.EncryptedConfig,
		&r.WorkflowIntegrationID, &r.Enabled, &r.CreatedAt, &r.UpdatedAt, &types, &ids)
	if err != nil {
		return nil, err
	}
	r.Recipients = make([]models.Recipient, 0, len(types))
	for i, typ := range types {
		r.Recipients = append(r.Recipients, models.Recipient{Type: typ, ID: ids[i]})
	}
	return models.RestoreChannel(&r), nil
}
func findChannel(ctx context.Context, q pg.Querier, id string) (*models.Channel, error) {
	return scanOne(q.QueryRow(ctx, channelSelect+` WHERE c.id=@id`, pgx.NamedArgs{"id": id}), scanChannel)
}
func (p *channelPostgres) Find(ctx context.Context, id string, source pgtx.ReadFrom) (*models.Channel, error) {
	return findChannel(ctx, p.conn.Reader(source), id)
}
func listChannels(ctx context.Context, q pg.Querier, ids []string) ([]*models.Channel, error) {
	return collect(ctx, q, channelSelect+` WHERE EXISTS(SELECT 1 FROM alert_channel_memberships m
 WHERE m."channelId"=c.id AND m."alertId"=ANY(@ids::uuid[]))`+channelOrder, pgx.NamedArgs{"ids": ids},
		func(row pgx.CollectableRow) (*models.Channel, error) { return scanChannel(row) })
}
func (p *channelPostgres) ListByAlert(ctx context.Context, id string, source pgtx.ReadFrom) ([]*models.Channel, error) {
	return p.ListByAlerts(ctx, []string{id}, source)
}
func (p *channelPostgres) ListByAlerts(ctx context.Context, ids []string, source pgtx.ReadFrom) ([]*models.Channel, error) {
	return listChannels(ctx, p.conn.Reader(source), ids)
}
func (p *channelPostgres) ListByAlertForUpdate(ctx context.Context, id string) ([]*models.Channel, error) {
	q := p.conn.Writer()
	ids, err := collect(ctx, q, `SELECT "channelId"::text FROM alert_channel_memberships WHERE "alertId"=@id`, pgx.NamedArgs{"id": id}, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	if err := lockRows(ctx, q, "alert_channels", ids); err != nil {
		return nil, err
	}
	return listChannels(ctx, q, []string{id})
}
func (p *channelPostgres) ListAlertsByWorkflowIntegration(ctx context.Context, id string, source pgtx.ReadFrom) ([]AlertRef, error) {
	return collect(ctx, p.conn.Reader(source), `SELECT DISTINCT a.id::text AS id,a."projectId" FROM alert_channels c
 JOIN alert_channel_memberships m ON c.id=m."channelId" JOIN alerts a ON a.id=m."alertId"
 WHERE c."workflowIntegrationId"=@id ORDER BY id`, pgx.NamedArgs{"id": id}, pgx.RowToStructByPos[AlertRef])
}
func recipientArrays(recipients []models.Recipient) ([]string, []string) {
	kinds := make([]string, 0, len(recipients))
	ids := make([]string, 0, len(recipients))
	for _, r := range recipients {
		kinds = append(kinds, string(r.Type))
		ids = append(ids, r.ID)
	}
	return kinds, ids
}
func insertRecipients(ctx context.Context, q pg.Querier, id string, recipients []models.Recipient) error {
	kinds, ids := recipientArrays(recipients)
	_, err := exec(ctx, q, `INSERT INTO alert_channel_recipients ("channelId","principalType","principalId")
 SELECT @channel::uuid,* FROM unnest(@types::text[],@ids::text[])`, pgx.NamedArgs{"channel": id, "types": kinds, "ids": ids})
	return err
}
func channelArgs(r *models.ChannelRecord) pgx.NamedArgs {
	return pgx.NamedArgs{"id": r.ID, "org": r.OrgID, "project": r.ProjectID, "actor": r.ActorID, "actorType": r.ActorType,
		"name": r.Name, "kind": r.Type, "config": r.EncryptedConfig, "integration": r.WorkflowIntegrationID, "enabled": r.Enabled}
}
func (p *channelPostgres) Create(ctx context.Context, c *models.Channel, alert string) (*models.Channel, error) {
	r := c.Record()
	q := p.conn.Writer()
	err := q.QueryRow(ctx, `INSERT INTO alert_channels (id,"orgId","projectId","createdByActorId","createdByActorType",name,
 "channelType","encryptedConfig","workflowIntegrationId",enabled)
 VALUES (@id,@org,@project,@actor,@actorType,@name,@kind,@config,@integration,@enabled)
 RETURNING "createdAt","updatedAt"`, channelArgs(&r)).Scan(&r.CreatedAt, &r.UpdatedAt)
	if err != nil {
		return nil, dbError(err)
	}
	if err := insertRecipients(ctx, q, r.ID, r.Recipients); err != nil {
		return nil, err
	}
	_, err = exec(ctx, q, `INSERT INTO alert_channel_memberships ("alertId","channelId") VALUES (@alert,@channel)`,
		pgx.NamedArgs{"alert": alert, "channel": r.ID})
	if err != nil {
		return nil, err
	}
	return models.RestoreChannel(&r), nil
}
func (p *channelPostgres) Save(ctx context.Context, c *models.Channel) (*models.Channel, error) {
	r := c.Record()
	q := p.conn.Writer()
	n, err := exec(ctx, q, `UPDATE alert_channels SET name=@name,"encryptedConfig"=@config,
 "workflowIntegrationId"=@integration,enabled=@enabled WHERE id=@id`, channelArgs(&r))
	if n == 0 || err != nil {
		return nil, err
	}
	if c.HasReplacedRecipients() {
		if _, err := exec(ctx, q, `DELETE FROM alert_channel_recipients WHERE "channelId"=@id`, pgx.NamedArgs{"id": r.ID}); err != nil {
			return nil, err
		}
		if err := insertRecipients(ctx, q, r.ID, r.Recipients); err != nil {
			return nil, err
		}
	}
	return findChannel(ctx, q, r.ID)
}
func (p *channelPostgres) DeleteByIDs(ctx context.Context, ids []string) error {
	q := p.conn.Writer()
	if err := lockRows(ctx, q, "alert_channels", ids); err != nil {
		return err
	}
	_, err := exec(ctx, q, `DELETE FROM alert_channels WHERE id=ANY(@ids::uuid[])`, pgx.NamedArgs{"ids": ids})
	return err
}

const recipientScopeSelect = `SELECT r."channelId"::text,r."principalType",r."principalId",c."orgId"::text,c."projectId"
 FROM alert_channel_recipients r JOIN alert_channels c ON c.id=r."channelId"`

func scanRecipient(row pgx.CollectableRow) (RecipientInScope, error) {
	var r RecipientInScope
	err := row.Scan(&r.ChannelID, &r.Type, &r.ID, &r.OrgID, &r.ProjectID)
	return r, err
}
func (p *channelPostgres) ListRecipientsByPrincipals(ctx context.Context, groups []PrincipalGroup, source pgtx.ReadFrom) ([]RecipientInScope, error) {
	var principals []models.Recipient
	for _, group := range groups {
		for _, id := range group.IDs {
			principals = append(principals, models.Recipient{Type: group.Type, ID: id})
		}
	}
	kinds, ids := recipientArrays(principals)
	return collect(ctx, p.conn.Reader(source), recipientScopeSelect+` WHERE (r."principalType",r."principalId")
 IN (SELECT * FROM unnest(@types::text[],@ids::text[])) ORDER BY r."channelId",r."principalType",r."principalId"`,
		pgx.NamedArgs{"types": kinds, "ids": ids}, scanRecipient)
}
func disableEmptyChannels(ctx context.Context, q pg.Querier, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := exec(ctx, q, `UPDATE alert_channels c SET enabled=false WHERE c.id=ANY(@ids::uuid[])
 AND c."channelType"=@email AND c.enabled AND NOT EXISTS(SELECT 1 FROM alert_channel_recipients r WHERE r."channelId"=c.id)`,
		pgx.NamedArgs{"ids": ids, "email": models.ChannelEmail})
	return err
}
func (p *channelPostgres) DeleteRecipients(ctx context.Context, rows []RecipientKey) error {
	if len(rows) == 0 {
		return nil
	}
	channels := make([]string, 0, len(rows))
	recipients := make([]models.Recipient, 0, len(rows))
	for _, r := range rows {
		channels = append(channels, r.ChannelID)
		recipients = append(recipients, r.Recipient)
	}
	types, ids := recipientArrays(recipients)
	q := p.conn.Writer()
	if err := lockRows(ctx, q, "alert_channels", channels); err != nil {
		return err
	}
	deleted, err := collect(ctx, q, `DELETE FROM alert_channel_recipients WHERE ("channelId","principalType","principalId")
 IN (SELECT * FROM unnest(@channels::uuid[],@types::text[],@ids::text[])) RETURNING "channelId"::text`,
		pgx.NamedArgs{"channels": channels, "types": types, "ids": ids}, pgx.RowTo[string])
	if err != nil {
		return err
	}
	return disableEmptyChannels(ctx, q, deleted)
}
func (p *channelPostgres) DeleteRecipientsByPrincipals(ctx context.Context, group PrincipalGroup) error {
	if len(group.IDs) == 0 {
		return nil
	}
	q := p.conn.Writer()
	args := pgx.NamedArgs{"type": group.Type, "ids": group.IDs}
	const matching = ` WHERE "principalType"=@type AND "principalId"=ANY(@ids::text[])`
	channels, err := collect(ctx, q, `SELECT DISTINCT "channelId"::text FROM alert_channel_recipients`+matching, args, pgx.RowTo[string])
	if err != nil || len(channels) == 0 {
		return err
	}
	if err := lockRows(ctx, q, "alert_channels", channels); err != nil {
		return err
	}
	args["channels"] = channels
	deleted, err := collect(ctx, q, `DELETE FROM alert_channel_recipients`+matching+`
 AND "channelId"=ANY(@channels::uuid[]) RETURNING "channelId"::text`, args, pgx.RowTo[string])
	if err != nil {
		return err
	}
	return disableEmptyChannels(ctx, q, deleted)
}
func (p *channelPostgres) ListUserRecipients(ctx context.Context, after *RecipientPosition, limit int, source pgtx.ReadFrom) ([]RecipientInScope, error) {
	args := pgx.NamedArgs{"typ": models.PrincipalUser, "limit": limit}
	where := ` WHERE r."principalType"=@typ`
	if after != nil {
		where += ` AND (r."channelId",r."principalId")>(@channel::uuid,@user::text)`
		args["channel"] = after.ChannelID
		args["user"] = after.UserID
	}
	return collect(ctx, p.conn.Reader(source), recipientScopeSelect+where+` ORDER BY r."channelId",r."principalId" LIMIT @limit`, args, scanRecipient)
}
