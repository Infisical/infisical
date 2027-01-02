package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	deliveryInsertChunk = 1000
	// Milliseconds, as statement_timeout takes them; set for the transaction only.
	staleSweepStatementTimeoutText  = "30000"
	orphanPruneStatementTimeoutText = "30000"
)

type deliveryPostgres struct{ conn pgtx.Conn }

// NewDeliveryPostgres returns the DeliveryStore backed by the audit_log_stream_outbox table.
func NewDeliveryPostgres(conn pgtx.Conn) DeliveryStore { return &deliveryPostgres{conn: conn} }

type deliveryRow struct {
	ID       int64           `db:"id"`
	StreamID uuid.UUID       `db:"streamId"`
	OrgID    uuid.UUID       `db:"orgId"`
	Payload  json.RawMessage `db:"payload"`
	Attempts int             `db:"attempts"`
}

const deliveryColumns = `id, "streamId", "orgId", payload, attempts`

func deliveryErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to access audit log stream deliveries").WithErrf("%s: %w", op, err)
}

func collectDeliveries(rows pgx.Rows, queryErr error, op string) ([]*models.Delivery, error) {
	if queryErr != nil {
		return nil, deliveryErr(op, queryErr)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[deliveryRow])
	if err != nil {
		return nil, deliveryErr(op, err)
	}
	deliveries := make([]*models.Delivery, 0, len(found))
	for _, r := range found {
		deliveries = append(deliveries, models.RestoreDelivery(&models.DeliveryRecord{
			ID: r.ID, StreamID: r.StreamID, OrgID: r.OrgID, Payload: r.Payload, Attempts: r.Attempts,
		}))
	}
	return deliveries, nil
}

func (p *deliveryPostgres) InsertMany(ctx context.Context, deliveries []NewDelivery) error {
	for start := 0; start < len(deliveries); start += deliveryInsertChunk {
		chunk := deliveries[start:min(start+deliveryInsertChunk, len(deliveries))]
		streamIDs, orgIDs, eventIDs := make([]uuid.UUID, len(chunk)), make([]uuid.UUID, len(chunk)), make([]uuid.UUID, len(chunk))
		payloads := make([]string, len(chunk))
		for i, d := range chunk {
			streamIDs[i], orgIDs[i], eventIDs[i], payloads[i] = d.StreamID, d.OrgID, d.EventID, string(d.Payload)
		}
		_, err := p.conn.Writer().Exec(ctx, `
			INSERT INTO audit_log_stream_outbox ("streamId", "orgId", "auditLogId", payload, status)
			SELECT s, o, a, p::jsonb, 'pending'
			FROM unnest(@streamIDs::uuid[], @orgIDs::uuid[], @eventIDs::uuid[], @payloads::text[]) AS t(s, o, a, p)
			ON CONFLICT DO NOTHING`,
			pgx.NamedArgs{"streamIDs": streamIDs, "orgIDs": orgIDs, "eventIDs": eventIDs, "payloads": payloads})
		if err != nil {
			return deliveryErr("InsertMany", err)
		}
	}
	return nil
}

func (p *deliveryPostgres) ClaimBatch(ctx context.Context, streamID uuid.UUID, limit int) ([]*models.Delivery, error) {
	rows, err := p.conn.Writer().Query(ctx, `
		UPDATE audit_log_stream_outbox SET status = 'processing', "lockedAt" = NOW()
		WHERE id IN (
			SELECT id FROM audit_log_stream_outbox
			WHERE "streamId" = @streamID AND status = ANY(@due) AND "nextRetryAt" <= NOW()
			ORDER BY "nextRetryAt" ASC, id ASC
			LIMIT @limit
			FOR UPDATE SKIP LOCKED)
		RETURNING `+deliveryColumns,
		pgx.NamedArgs{"streamID": streamID, "due": dueStatuses(), "limit": limit})
	return collectDeliveries(rows, err, "ClaimBatch")
}

func dueStatuses() []string {
	due := make([]string, 0, len(models.DueDeliveryStatuses))
	for _, status := range models.DueDeliveryStatuses {
		due = append(due, string(status))
	}
	return due
}

// Retries are grouped by attempt count, so each group shares one backoff draw. Attempts and the
// retry clock are counted in the database.
func (p *deliveryPostgres) SaveOutcomes(ctx context.Context, deliveries []*models.Delivery) error {
	var delivered, dropped []int64
	retried := map[int][]*models.Delivery{}
	var retryOrder []int
	for _, d := range deliveries {
		switch d.Outcome() {
		case models.OutcomeDelivered:
			delivered = append(delivered, d.ID())
		case models.OutcomeDropped:
			dropped = append(dropped, d.ID())
		case models.OutcomeRetry:
			if _, seen := retried[d.Attempts()]; !seen {
				retryOrder = append(retryOrder, d.Attempts())
			}
			retried[d.Attempts()] = append(retried[d.Attempts()], d)
		}
	}
	writer := p.conn.Writer()
	if len(delivered) > 0 {
		if _, err := writer.Exec(ctx, `UPDATE audit_log_stream_outbox SET status = 'delivered', "lockedAt" = NULL WHERE id = ANY(@ids)`,
			pgx.NamedArgs{"ids": delivered}); err != nil {
			return deliveryErr("SaveOutcomes(delivered)", err)
		}
	}
	for _, attempts := range retryOrder {
		group := retried[attempts]
		ids := make([]int64, 0, len(group))
		for _, d := range group {
			ids = append(ids, d.ID())
		}
		delay, _ := group[0].DrawRetryDelay()
		if _, err := writer.Exec(ctx, `
			UPDATE audit_log_stream_outbox
			SET status = 'retry', attempts = attempts + 1, "nextRetryAt" = NOW() + make_interval(secs => @delayMs::double precision / 1000), "lockedAt" = NULL
			WHERE id = ANY(@ids)`,
			pgx.NamedArgs{"ids": ids, "delayMs": delay.Milliseconds()}); err != nil {
			return deliveryErr("SaveOutcomes(retry)", err)
		}
	}
	if len(dropped) > 0 {
		if _, err := writer.Exec(ctx, `DELETE FROM audit_log_stream_outbox WHERE id = ANY(@ids)`, pgx.NamedArgs{"ids": dropped}); err != nil {
			return deliveryErr("SaveOutcomes(dropped)", err)
		}
	}
	return nil
}

func (p *deliveryPostgres) LockStaleClaims(ctx context.Context, threshold time.Duration, limit int) ([]*models.Delivery, error) {
	writer := p.conn.Writer()
	if _, err := writer.Exec(ctx, `SELECT set_config('statement_timeout', @timeout, true)`,
		pgx.NamedArgs{"timeout": staleSweepStatementTimeoutText}); err != nil {
		return nil, deliveryErr("LockStaleClaims(timeout)", err)
	}
	rows, err := writer.Query(ctx, `
		SELECT `+deliveryColumns+` FROM audit_log_stream_outbox
		WHERE status = 'processing' AND "lockedAt" < NOW() - make_interval(secs => @thresholdMs::double precision / 1000)
		ORDER BY "lockedAt" ASC
		LIMIT @limit
		FOR UPDATE SKIP LOCKED`,
		pgx.NamedArgs{"thresholdMs": threshold.Milliseconds(), "limit": limit})
	return collectDeliveries(rows, err, "LockStaleClaims")
}

func (p *deliveryPostgres) ListStreamsWithOverdueDeliveries(ctx context.Context, from pgtx.ReadFrom) ([]StreamRef, error) {
	rows, err := p.conn.Reader(from).Query(ctx, `
		SELECT s.id, s."orgId", s.provider FROM audit_log_streams s
		WHERE EXISTS (
			SELECT 1 FROM audit_log_stream_outbox o
			WHERE o."streamId" = s.id AND o.status = ANY(@due) AND o."nextRetryAt" <= NOW())`,
		pgx.NamedArgs{"due": dueStatuses()})
	if err != nil {
		return nil, deliveryErr("ListStreamsWithOverdueDeliveries", err)
	}
	refs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (StreamRef, error) {
		var ref StreamRef
		return ref, row.Scan(&ref.StreamID, &ref.OrgID, &ref.Provider)
	})
	if err != nil {
		return nil, deliveryErr("ListStreamsWithOverdueDeliveries", err)
	}
	return refs, nil
}

func (p *deliveryPostgres) DeleteDeliveredOlderThan(ctx context.Context, retention time.Duration, batchSize int) (int, error) {
	tag, err := p.conn.Writer().Exec(ctx, `
		DELETE FROM audit_log_stream_outbox WHERE id IN (
			SELECT id FROM audit_log_stream_outbox
			WHERE status = 'delivered' AND "updatedAt" < NOW() - make_interval(secs => @retentionMs::double precision / 1000)
			LIMIT @batchSize)`,
		pgx.NamedArgs{"retentionMs": retention.Milliseconds(), "batchSize": batchSize})
	if err != nil {
		return 0, deliveryErr("DeleteDeliveredOlderThan", err)
	}
	return int(tag.RowsAffected()), nil
}

func (p *deliveryPostgres) DeleteOrphanedBatch(ctx context.Context, batchSize int) (int, error) {
	writer := p.conn.Writer()
	if _, err := writer.Exec(ctx, `SELECT set_config('statement_timeout', @timeout, true)`,
		pgx.NamedArgs{"timeout": orphanPruneStatementTimeoutText}); err != nil {
		return 0, deliveryErr("DeleteOrphanedBatch(timeout)", err)
	}
	tag, err := writer.Exec(ctx, `
		DELETE FROM audit_log_stream_outbox WHERE id IN (
			SELECT o.id FROM audit_log_stream_outbox o
			WHERE NOT EXISTS (SELECT 1 FROM audit_log_streams s WHERE s.id = o."streamId")
			LIMIT @batchSize)`,
		pgx.NamedArgs{"batchSize": batchSize})
	if err != nil {
		return 0, deliveryErr("DeleteOrphanedBatch", err)
	}
	return int(tag.RowsAffected()), nil
}
