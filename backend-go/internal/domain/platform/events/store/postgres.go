package store

import (
	"context"
	"sort"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the event_outbox table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, consumer, "eventId", "eventType", payload, "occurredAt", status, attempts, "lastError"`

type row struct {
	ID         int64     `db:"id"`
	Consumer   string    `db:"consumer"`
	EventID    uuid.UUID `db:"eventId"`
	EventType  string    `db:"eventType"`
	Payload    []byte    `db:"payload"`
	OccurredAt time.Time `db:"occurredAt"`
	Status     string    `db:"status"`
	Attempts   int       `db:"attempts"`
	LastError  *string   `db:"lastError"`
}

func (r *row) model() *models.Entry {
	return models.RestoreEntry(models.EntryRecord{
		ID: r.ID, Consumer: r.Consumer, EventID: r.EventID, EventType: r.EventType, Payload: r.Payload,
		OccurredAt: r.OccurredAt, Status: models.Status(r.Status), Attempts: r.Attempts, LastError: r.LastError,
	})
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to access the event outbox").WithErrf("EventOutbox: %s: %w", op, err)
}

func collect(rows pgx.Rows, queryErr error, op string) ([]*models.Entry, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, dbErr(op, err)
	}
	entries := make([]*models.Entry, len(found))
	for i := range found {
		entries[i] = found[i].model()
	}
	return entries, nil
}

func (s *postgres) Insert(ctx context.Context, deliveries []Delivery) error {
	if len(deliveries) == 0 {
		return nil
	}
	consumers := make([]string, len(deliveries))
	eventIDs := make([]uuid.UUID, len(deliveries))
	eventTypes := make([]string, len(deliveries))
	payloads := make([]string, len(deliveries))
	occurredAts := make([]time.Time, len(deliveries))
	for i, delivery := range deliveries {
		consumers[i] = delivery.Consumer
		eventIDs[i] = delivery.Event.ID()
		eventTypes[i] = delivery.Event.Type()
		payloads[i] = string(delivery.Event.Data())
		occurredAts[i] = delivery.Event.OccurredAt()
	}
	// One array per column keeps the statement at five parameters however many events a bulk write emits.
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO event_outbox (consumer, "eventId", "eventType", payload, "occurredAt")
		SELECT consumer, event_id, event_type, payload::jsonb, occurred_at
		FROM unnest(@consumers::text[], @eventIds::uuid[], @eventTypes::text[], @payloads::text[], @occurredAts::timestamptz[])
			AS t(consumer, event_id, event_type, payload, occurred_at)
		ON CONFLICT (consumer, "eventId") DO NOTHING`,
		pgx.NamedArgs{
			"consumers": consumers, "eventIds": eventIDs, "eventTypes": eventTypes,
			"payloads": payloads, "occurredAts": occurredAts,
		})
	if err != nil {
		return dbErr("insert", err)
	}
	return nil
}

func (s *postgres) FindDueConsumers(ctx context.Context, consumers []string) ([]string, error) {
	if len(consumers) == 0 {
		return nil, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT consumer FROM event_outbox
		WHERE consumer = ANY(@consumers) AND status IN ('pending', 'retry') AND "nextRetryAt" <= NOW()
		GROUP BY consumer`, pgx.NamedArgs{"consumers": consumers})
	if err != nil {
		return nil, dbErr("findDueConsumers", err)
	}
	due, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, dbErr("findDueConsumers", err)
	}
	return due, nil
}

func (s *postgres) FindOldestPendingAges(ctx context.Context) ([]PendingAge, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT consumer, EXTRACT(EPOCH FROM (NOW() - MIN("occurredAt")))::float8
		FROM event_outbox
		WHERE status IN ('pending', 'retry', 'processing')
		GROUP BY consumer`)
	if err != nil {
		return nil, dbErr("findOldestPendingAgeSeconds", err)
	}
	ages, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (PendingAge, error) {
		var age PendingAge
		var seconds float64
		err := r.Scan(&age.Consumer, &seconds)
		age.Age = time.Duration(seconds * float64(time.Second))
		return age, err
	})
	if err != nil {
		return nil, dbErr("findOldestPendingAgeSeconds", err)
	}
	return ages, nil
}

// ClaimBatch is one statement, so its row locks last only as long as the UPDATE.
func (s *postgres) ClaimBatch(ctx context.Context, consumer string, limit int) (*models.Claim, error) {
	lockToken := uuid.New()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE event_outbox
		SET status = 'processing', "lockedAt" = NOW(), "lockToken" = @lockToken
		WHERE id IN (
			SELECT id FROM event_outbox
			WHERE consumer = @consumer AND status IN ('pending', 'retry') AND "nextRetryAt" <= NOW()
			ORDER BY id ASC
			LIMIT @limit
			FOR UPDATE SKIP LOCKED
		)
		RETURNING `+columns, pgx.NamedArgs{"lockToken": lockToken, "consumer": consumer, "limit": limit})
	entries, err := collect(rows, err, "claimBatch")
	if err != nil {
		return nil, err
	}
	// RETURNING order is arbitrary and consumers are promised write order.
	sort.Slice(entries, func(i, j int) bool { return entries[i].ID() < entries[j].ID() })
	return models.RestoreClaim(lockToken, entries), nil
}

// ExtendClaim is scoped to the token so a late heartbeat cannot refresh another worker's claim.
func (s *postgres) ExtendClaim(ctx context.Context, claim *models.Claim) error {
	if claim.IsEmpty() {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `
		UPDATE event_outbox SET "lockedAt" = NOW()
		WHERE id = ANY(@ids) AND status = 'processing' AND "lockToken" = @lockToken`,
		pgx.NamedArgs{"ids": claim.EntryIDs(), "lockToken": claim.LockToken()})
	if err != nil {
		return dbErr("extendClaim", err)
	}
	return nil
}

func (s *postgres) SaveSettled(ctx context.Context, claim *models.Claim) (int, error) {
	lockToken := claim.LockToken()
	saved, err := s.saveOutcomes(ctx, claim.Entries(), &lockToken)
	if err != nil {
		return 0, dbErr("saveSettled", err)
	}
	return saved, nil
}

func (s *postgres) LockStaleClaims(ctx context.Context, threshold time.Duration, limit int) ([]*models.Entry, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		SELECT `+columns+` FROM event_outbox
		WHERE status = 'processing' AND "lockedAt" < NOW() - make_interval(secs => @thresholdSeconds)
		ORDER BY "lockedAt" ASC
		LIMIT @limit
		FOR UPDATE SKIP LOCKED`,
		pgx.NamedArgs{"thresholdSeconds": threshold.Seconds(), "limit": limit})
	return collect(rows, err, "lockStaleClaims")
}

func (s *postgres) SaveExpired(ctx context.Context, entries []*models.Entry) error {
	if _, err := s.saveOutcomes(ctx, entries, nil); err != nil {
		return dbErr("saveExpired", err)
	}
	return nil
}

func (s *postgres) DeleteTerminalOlderThan(ctx context.Context, deliveredBefore, failedBefore time.Time, batchSize int) (int, error) {
	tag, err := s.conn.Writer().Exec(ctx, `
		DELETE FROM event_outbox
		WHERE id IN (
			SELECT id FROM event_outbox
			WHERE (status = 'delivered' AND "updatedAt" < @deliveredBefore)
			   OR (status = 'failed' AND "updatedAt" < @failedBefore)
			LIMIT @batchSize
		)`, pgx.NamedArgs{"deliveredBefore": deliveredBefore, "failedBefore": failedBefore, "batchSize": batchSize})
	if err != nil {
		return 0, dbErr("deleteTerminalOlderThan", err)
	}
	return int(tag.RowsAffected()), nil
}

type outcome struct {
	status    models.Status
	attempts  int
	lastError string
	hasError  bool
}

// saveOutcomes runs one UPDATE per distinct outcome, so entries on the same
// attempt share one retry delay, and the retry clock runs in the database.
// With heldBy set, only entries that token still holds are written.
func (s *postgres) saveOutcomes(ctx context.Context, entries []*models.Entry, heldBy *uuid.UUID) (int, error) {
	groups := map[outcome][]*models.Entry{}
	var order []outcome
	for _, entry := range entries {
		rec := entry.Record()
		key := outcome{status: rec.Status, attempts: rec.Attempts, lastError: entry.LastError(), hasError: rec.LastError != nil}
		if _, seen := groups[key]; !seen {
			order = append(order, key)
		}
		groups[key] = append(groups[key], entry)
	}

	saved := 0
	for _, key := range order {
		group := groups[key]
		ids := make([]int64, len(group))
		for i, entry := range group {
			ids[i] = entry.ID()
		}
		rec := group[0].Record()
		args := pgx.NamedArgs{
			"ids": ids, "status": string(rec.Status), "attempts": rec.Attempts, "lastError": rec.LastError,
			"retryDelaySeconds": nil, "lockToken": heldBy,
		}
		if delay, waiting := group[0].DrawRetryDelay(); waiting {
			args["retryDelaySeconds"] = delay.Seconds()
		}
		tag, err := s.conn.Writer().Exec(ctx, `
			UPDATE event_outbox
			SET status = @status, "lastError" = @lastError, attempts = @attempts, "lockedAt" = NULL, "lockToken" = NULL,
				"nextRetryAt" = CASE WHEN @retryDelaySeconds::float8 IS NULL THEN "nextRetryAt"
					ELSE NOW() + make_interval(secs => @retryDelaySeconds::float8) END
			WHERE id = ANY(@ids)
				AND (@lockToken::uuid IS NULL OR (status = 'processing' AND "lockToken" = @lockToken::uuid))`, args)
		if err != nil {
			return saved, err
		}
		saved += int(tag.RowsAffected())
	}
	return saved, nil
}
