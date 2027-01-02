package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const deliveredFrom = ` FROM alert_history h JOIN alert_history_target t ON t."alertHistoryId"=h.id
 WHERE h."alertId"=@alert AND t.status=@success`

func (p *historyPostgres) Create(ctx context.Context, entry *models.HistoryEntry) error {
	r := entry.Record()
	q := p.conn.Writer()
	if _, err := exec(ctx, q, `INSERT INTO alert_history (id,"alertId","eventId",status) VALUES (@id,@alert,@event,@status)`,
		pgx.NamedArgs{"id": r.ID, "alert": r.AlertID, "event": r.EventID, "status": r.Status}); err != nil {
		return err
	}
	if len(r.Deliveries) == 0 {
		return nil
	}
	targets := make([]string, 0, len(r.Deliveries))
	channels := make([]*string, 0, len(r.Deliveries))
	kinds := make([]string, 0, len(r.Deliveries))
	statuses := make([]string, 0, len(r.Deliveries))
	for _, d := range r.Deliveries {
		targets = append(targets, d.TargetID)
		channels = append(channels, d.ChannelID)
		kinds = append(kinds, string(d.ChannelType))
		statuses = append(statuses, string(d.Status))
	}
	_, err := exec(ctx, q, `INSERT INTO alert_history_target ("alertHistoryId","targetId","channelId","channelType",status)
 SELECT @history::uuid,* FROM unnest(@targets::text[],@channels::uuid[],@types::text[],@statuses::text[])`,
		pgx.NamedArgs{"history": r.ID, "targets": targets, "channels": channels, "types": kinds, "statuses": statuses})
	return err
}
func (p *historyPostgres) ListRecentlyAlertedTargets(ctx context.Context, alert string, ids []string, since time.Time, source pgtx.ReadFrom) ([]TargetDelivery, error) {
	return collect(ctx, p.conn.Reader(source), `SELECT DISTINCT t."channelId"::text,t."targetId"`+deliveredFrom+
		` AND t."channelId" IS NOT NULL AND t."targetId"=ANY(@targets::text[]) AND h."triggeredAt">=@since`,
		pgx.NamedArgs{"alert": alert, "success": models.RunSuccess, "targets": ids, "since": since}, pgx.RowToStructByPos[TargetDelivery])
}
func (p *historyPostgres) ListDeliveredChannelIDsForEvent(ctx context.Context, alert, event string, source pgtx.ReadFrom) ([]string, error) {
	return collect(ctx, p.conn.Reader(source), `SELECT DISTINCT t."channelId"::text`+deliveredFrom+
		` AND h."eventId"=@event AND t."channelId" IS NOT NULL`,
		pgx.NamedArgs{"alert": alert, "event": event, "success": models.RunSuccess}, pgx.RowTo[string])
}
func (p *historyPostgres) ListDeliveredTargets(ctx context.Context, alert string, channels, targets []string, since time.Time, source pgtx.ReadFrom) ([]DeliveredTarget, error) {
	if len(channels) == 0 || len(targets) == 0 {
		return []DeliveredTarget{}, nil
	}
	return collect(ctx, p.conn.Reader(source), `SELECT t."targetId",max(h."triggeredAt"),
 count(DISTINCT t."channelId") FILTER (WHERE h."triggeredAt">=@since)>=@count::bigint`+deliveredFrom+
		` AND t."targetId"=ANY(@targets::text[]) AND t."channelId"=ANY(@channels::uuid[])
 GROUP BY t."targetId" HAVING count(DISTINCT t."channelId")>=@count`,
		pgx.NamedArgs{"alert": alert, "success": models.RunSuccess, "targets": targets, "channels": channels, "count": len(channels), "since": since},
		pgx.RowToStructByPos[DeliveredTarget])
}
func (p *historyPostgres) ListLatestRuns(ctx context.Context, ids []string, source pgtx.ReadFrom) ([]LatestRun, error) {
	return collect(ctx, p.conn.Reader(source), `SELECT DISTINCT ON ("alertId") "alertId"::text,"triggeredAt",status
 FROM alert_history WHERE "alertId"=ANY(@ids::uuid[]) ORDER BY "alertId","triggeredAt" DESC`,
		pgx.NamedArgs{"ids": ids}, pgx.RowToStructByPos[LatestRun])
}
func (p *historyPostgres) DeleteBatchOlderThan(ctx context.Context, before time.Time, limit int) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	return exec(ctx, p.conn.Writer(), `DELETE FROM alert_history WHERE id IN (SELECT id FROM alert_history
 WHERE "triggeredAt"<@before ORDER BY "triggeredAt" LIMIT @limit)`, pgx.NamedArgs{"before": before, "limit": limit})
}
