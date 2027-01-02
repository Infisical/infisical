package store

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const alertColumns = `a.id::text,a."orgId"::text,a."projectId",a."createdByActorId"::text,a."createdByActorType",
 a."resourceType",a."resourceId",a."eventType",a."triggerType",a.name,a.description,a.condition,a.enabled,a."createdAt",a."updatedAt"`
const channelIDs = `ARRAY(SELECT m."channelId"::text FROM alert_channel_memberships m WHERE m."alertId"=a.id ORDER BY m."createdAt",m."channelId")`
const alertSelect = `SELECT ` + alertColumns + `,` + channelIDs + ` FROM alerts a`
const alertOrder = ` ORDER BY a."createdAt",a.id`
const enabledChannel = ` EXISTS (SELECT 1 FROM alert_channel_memberships m JOIN alert_channels c ON c.id=m."channelId" WHERE m."alertId"=a.id AND c.enabled)`

func scanAlert(row pgx.Row) (*models.Alert, error) {
	var r models.AlertRecord
	err := row.Scan(&r.ID, &r.OrgID, &r.ProjectID, &r.ActorID, &r.ActorType, &r.ResourceType, &r.ResourceID, &r.EventType,
		&r.TriggerType, &r.Name, &r.Description, &r.Condition, &r.Enabled, &r.CreatedAt, &r.UpdatedAt, &r.ChannelIDs)
	if err != nil {
		return nil, err
	}
	return models.RestoreAlert(&r), nil
}
func listAlerts(ctx context.Context, q pg.Querier, where string, args pgx.NamedArgs) ([]*models.Alert, error) {
	return collect(ctx, q, alertSelect+where, args, func(row pgx.CollectableRow) (*models.Alert, error) { return scanAlert(row) })
}
func (p *alertPostgres) Find(ctx context.Context, id string, source pgtx.ReadFrom) (*models.Alert, error) {
	return scanOne(p.conn.Reader(source).QueryRow(ctx, alertSelect+` WHERE a.id=@id`, pgx.NamedArgs{"id": id}), scanAlert)
}
func (p *alertPostgres) FindForUpdate(ctx context.Context, id string) (*models.Alert, error) {
	q := p.conn.Writer()
	if err := lockRows(ctx, q, "alerts", []string{id}); err != nil {
		return nil, err
	}
	return scanOne(q.QueryRow(ctx, alertSelect+` WHERE a.id=@id`, pgx.NamedArgs{"id": id}), scanAlert)
}
func (p *alertPostgres) ListEnabledScheduled(ctx context.Context, typ string, source pgtx.ReadFrom) ([]*models.Alert, error) {
	return listAlerts(ctx, p.conn.Reader(source), ` WHERE a."resourceType"=@kind AND a."triggerType"=@trigger AND a.enabled AND`+enabledChannel+alertOrder, pgx.NamedArgs{"kind": typ, "trigger": models.TriggerScheduled})
}
func eventArgs(s EventScope) pgx.NamedArgs {
	return pgx.NamedArgs{"org": s.OrgID, "project": nonempty(s.ProjectID), "kind": s.ResourceType, "event": s.EventType, "resource": nonempty(s.ResourceID)}
}
func nonempty(value *string) *string {
	if value != nil && *value == "" {
		return nil
	}
	return value
}

const eventFilter = ` WHERE a."orgId"=@org AND a."resourceType"=@kind AND a."eventType"=@event AND a."resourceId" IS NOT DISTINCT FROM @resource::varchar`

func (p *alertPostgres) ListEnabledForEvent(ctx context.Context, s EventScope, source pgtx.ReadFrom) ([]*models.Alert, error) {
	args := eventArgs(s)
	args["trigger"] = models.TriggerEvent
	return listAlerts(ctx, p.conn.Reader(source), eventFilter+` AND (@project::varchar IS NULL OR a."projectId"=@project OR a."projectId" IS NULL)
 AND a."triggerType"=@trigger AND a.enabled AND`+enabledChannel+alertOrder, args)
}

const exactScope = ` WHERE a."orgId"=@org AND a."projectId" IS NOT DISTINCT FROM @project::varchar`

func (p *alertPostgres) ListByScope(ctx context.Context, f ScopeFilter, source pgtx.ReadFrom) ([]*models.Alert, error) {
	return listAlerts(ctx, p.conn.Reader(source), exactScope+` AND a."resourceType"=@kind AND
 (NOT @exact OR a."resourceId" IS NOT DISTINCT FROM @resource::varchar)
 AND (@enabled::bool IS NULL OR a.enabled=@enabled)`+alertOrder, pgx.NamedArgs{
		"org": f.OrgID, "project": nonempty(f.ProjectID), "kind": f.ResourceType, "exact": f.ScopeWideOnly || f.ResourceID != nil, "resource": f.ResourceID, "enabled": f.Enabled})
}
func (p *alertPostgres) ListByChannel(ctx context.Context, id string, source pgtx.ReadFrom) ([]*models.Alert, error) {
	return listAlerts(ctx, p.conn.Reader(source), ` JOIN alert_channel_memberships m ON m."alertId"=a.id WHERE m."channelId"=@id`+alertOrder, pgx.NamedArgs{"id": id})
}
func (p *alertPostgres) FindScopedDuplicate(ctx context.Context, s EventScope, source pgtx.ReadFrom) (*models.Alert, error) {
	return scanOne(p.conn.Reader(source).QueryRow(ctx, alertSelect+eventFilter+` AND a."projectId" IS NOT DISTINCT FROM @project::varchar LIMIT 1`, eventArgs(s)), scanAlert)
}
func count(ctx context.Context, q pg.Querier, sql string, args pgx.NamedArgs) (int, error) {
	n, err := scanOne(q.QueryRow(ctx, sql, args), func(row pgx.Row) (int, error) { var n int; err := row.Scan(&n); return n, err })
	return n, err
}
func (p *alertPostgres) CountForResource(ctx context.Context, s models.Scope, kind, id string) (int, error) {
	return count(ctx, p.conn.Writer(), `SELECT count(*) FROM alerts a`+exactScope+` AND a."resourceType"=@kind AND a."resourceId"=@id`, pgx.NamedArgs{"org": s.OrgID, "project": nonempty(s.ProjectID), "kind": kind, "id": id})
}
func (p *alertPostgres) CountInScope(ctx context.Context, s models.Scope, exclude []string) (int, error) {
	return count(ctx, p.conn.Writer(), `SELECT count(*) FROM alerts a`+exactScope+` AND a."createdByActorType"<>'platform' AND NOT a."resourceType"=ANY(@exclude::text[])`,
		pgx.NamedArgs{"org": s.OrgID, "project": nonempty(s.ProjectID), "exclude": append([]string{}, exclude...)})
}
func (p *alertPostgres) ListBySelector(ctx context.Context, s Selector, source pgtx.ReadFrom) ([]*models.Alert, error) {
	if s.IDs != nil {
		return listAlerts(ctx, p.conn.Reader(source), ` WHERE a.id=ANY(@ids::uuid[])`+alertOrder, pgx.NamedArgs{"ids": s.IDs})
	}
	var org *string
	if s.OrgID != "" {
		org = &s.OrgID
	}
	return listAlerts(ctx, p.conn.Reader(source), ` WHERE a."resourceType"=@kind AND a."resourceId"=ANY(@ids::text[])
 AND (@org::uuid IS NULL OR a."orgId"=@org) AND (@project::varchar IS NULL OR a."projectId"=@project)`+alertOrder,
		pgx.NamedArgs{"kind": s.ResourceType, "ids": s.ResourceIDs, "org": org, "project": nonempty(s.ProjectID)})
}
func (p *alertPostgres) ListByResourceTypeForUpdate(ctx context.Context, kind, project string) ([]*models.Alert, error) {
	q := p.conn.Writer()
	args := pgx.NamedArgs{"kind": kind, "project": project}
	const where = ` WHERE "resourceType"=@kind AND "projectId"=@project ORDER BY id`
	ids, err := collect(ctx, q, `SELECT id::text FROM alerts`+where+` FOR UPDATE`, args, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	return listAlerts(ctx, q, ` WHERE a.id=ANY(@ids::uuid[]) ORDER BY a.id`, pgx.NamedArgs{"ids": ids})
}
func (p *alertPostgres) ListResourceIDs(ctx context.Context, kind string, after *string, limit int, source pgtx.ReadFrom) ([]string, error) {
	return collect(ctx, p.conn.Reader(source), `SELECT DISTINCT "resourceId" FROM alerts WHERE "resourceType"=@kind AND "resourceId" IS NOT NULL
 AND (@after::varchar IS NULL OR "resourceId">@after) ORDER BY "resourceId" LIMIT @limit`,
		pgx.NamedArgs{"kind": kind, "after": after, "limit": limit}, pgx.RowTo[string])
}
func (p *alertPostgres) ListRecipientsForResources(ctx context.Context, f ResourceRecipients, source pgtx.ReadFrom) ([]ResourceRecipient, error) {
	return collect(ctx, p.conn.Reader(source), `SELECT DISTINCT a."resourceId",r."principalId" FROM alerts a
 JOIN alert_channel_memberships m ON a.id=m."alertId" JOIN alert_channels c ON c.id=m."channelId"
 JOIN alert_channel_recipients r ON r."channelId"=c.id
 WHERE a."resourceType"=@kind AND a."resourceId"=ANY(@ids::text[]) AND c."channelType"=@channel AND r."principalType"=@principal`,
		pgx.NamedArgs{"kind": f.ResourceType, "ids": f.ResourceIDs, "channel": f.ChannelType, "principal": f.PrincipalType}, pgx.RowToStructByPos[ResourceRecipient])
}
func alertArgs(r *models.AlertRecord) pgx.NamedArgs {
	var condition any
	if len(r.Condition) > 0 && string(r.Condition) != "null" {
		condition = r.Condition
	}
	return pgx.NamedArgs{"id": r.ID, "org": r.OrgID, "project": r.ProjectID, "actor": r.ActorID, "actorType": r.ActorType,
		"kind": r.ResourceType, "resource": r.ResourceID, "event": r.EventType, "trigger": r.TriggerType, "name": r.Name,
		"description": r.Description, "condition": condition, "enabled": r.Enabled, "channels": r.ChannelIDs}
}
func attach(ctx context.Context, q pg.Querier, args pgx.NamedArgs) error {
	_, err := exec(ctx, q, `INSERT INTO alert_channel_memberships ("alertId","channelId")
 SELECT @id::uuid,id FROM alert_channels WHERE id=ANY(@channels::uuid[]) ON CONFLICT ("alertId","channelId") DO NOTHING`, args)
	return err
}
func (p *alertPostgres) Create(ctx context.Context, a *models.Alert) (*models.Alert, error) {
	r := a.Record()
	q := p.conn.Writer()
	args := alertArgs(&r)
	err := q.QueryRow(ctx, `INSERT INTO alerts (id,"orgId","projectId","createdByActorId","createdByActorType","resourceType","resourceId",
 "eventType","triggerType",name,description,condition,enabled)
 VALUES (@id,@org,@project,@actor,@actorType,@kind,@resource,@event,@trigger,@name,@description,@condition::jsonb,@enabled)
 RETURNING "createdAt","updatedAt"`, args).Scan(&r.CreatedAt, &r.UpdatedAt)
	if err != nil {
		return nil, duplicateOrDB(err)
	}
	if err := attach(ctx, q, args); err != nil {
		return nil, err
	}
	return models.RestoreAlert(&r), nil
}
func (p *alertPostgres) Save(ctx context.Context, a *models.Alert) (*models.Alert, error) {
	r := a.Record()
	q := p.conn.Writer()
	args := alertArgs(&r)
	updated, err := scanOne(q.QueryRow(ctx, `UPDATE alerts a SET name=@name,description=@description,condition=@condition::jsonb,
 enabled=@enabled WHERE a.id=@id RETURNING `+alertColumns+`,@channels::text[]`, args), scanAlert)
	if updated == nil || err != nil {
		return updated, err
	}
	args["channels"] = append([]string{}, r.ChannelIDs...)
	if _, err := exec(ctx, q, `DELETE FROM alert_channel_memberships WHERE "alertId"=@id AND NOT "channelId"=ANY(@channels::uuid[])`, args); err != nil {
		return nil, err
	}
	if err := attach(ctx, q, args); err != nil {
		return nil, err
	}
	return updated, nil
}
func (p *alertPostgres) MoveToResource(ctx context.Context, kind, from, to string) error {
	_, err := p.conn.Writer().Exec(ctx, `UPDATE alerts SET "resourceId"=@to WHERE "resourceType"=@kind AND "resourceId"=@from`, pgx.NamedArgs{"to": to, "kind": kind, "from": from})
	if err != nil {
		return duplicateOrDB(err)
	}
	return nil
}
func (p *alertPostgres) DeleteByIDs(ctx context.Context, ids []string) (int, error) {
	q := p.conn.Writer()
	if err := lockRows(ctx, q, "alerts", ids); err != nil {
		return 0, err
	}
	return exec(ctx, q, `DELETE FROM alerts WHERE id=ANY(@ids::uuid[])`, pgx.NamedArgs{"ids": ids})
}
