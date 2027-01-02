//go:build integration

package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/domain/platform/events/store"
	eventstest "github.com/infisical/api/internal/domain/platform/events/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type stores struct{ outbox store.Store }

func harness(db pg.DB) func(t *testing.T) eventstest.Harness {
	runner := pgtx.NewRunner(db, func(c pgtx.Conn) stores { return stores{outbox: store.NewPostgres(c)} })
	return func(t *testing.T) eventstest.Harness {
		t.Helper()
		_, err := db.Primary().Exec(t.Context(), `DELETE FROM event_outbox`)
		require.NoError(t, err)
		return eventstest.Harness{
			Store: store.NewPostgres(pgtx.PoolConn(db)),
			InTx: func(t *testing.T, work func(s store.Store) error) {
				t.Helper()
				require.NoError(t, runner.Run(t.Context(), func(_ context.Context, st stores, _ *pgtx.Tx) error {
					return work(st.outbox)
				}))
			},
			Rows: func(t *testing.T, consumer string) []eventstest.Row {
				t.Helper()
				rows, err := db.Primary().Query(t.Context(), `
					SELECT id, consumer, "eventId", "eventType", payload, "occurredAt", status, attempts,
						"nextRetryAt", "lockedAt", "lockToken", "lastError", "updatedAt"
					FROM event_outbox WHERE consumer = @consumer ORDER BY id ASC`, pgx.NamedArgs{"consumer": consumer})
				require.NoError(t, err)
				found, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (eventstest.Row, error) {
					var out eventstest.Row
					var status string
					var payload []byte
					err := r.Scan(&out.ID, &out.Consumer, &out.EventID, &out.EventType, &payload, &out.OccurredAt, &status,
						&out.Attempts, &out.NextRetryAt, &out.LockedAt, &out.LockToken, &out.LastError, &out.UpdatedAt)
					out.Status, out.Payload = models.Status(status), payload
					return out, err
				})
				require.NoError(t, err)
				return found
			},
			// A trigger stamps updatedAt on every update, so backdating needs it off.
			Patch: func(t *testing.T, id int64, patch eventstest.Patch) {
				t.Helper()
				tx, err := db.Primary().Begin(t.Context())
				require.NoError(t, err)
				defer func() { _ = tx.Rollback(context.WithoutCancel(t.Context())) }()
				_, err = tx.Exec(t.Context(), `ALTER TABLE event_outbox DISABLE TRIGGER USER`)
				require.NoError(t, err)
				var status *string
				if patch.Status != nil {
					status = (*string)(patch.Status)
				}
				_, err = tx.Exec(t.Context(), `
					UPDATE event_outbox SET
						status = COALESCE(@status, status),
						attempts = COALESCE(@attempts, attempts),
						"nextRetryAt" = COALESCE(@nextRetryAt, "nextRetryAt"),
						"lockedAt" = COALESCE(@lockedAt, "lockedAt"),
						"updatedAt" = COALESCE(@updatedAt, "updatedAt")
					WHERE id = @id`, pgx.NamedArgs{
					"id": id, "status": status, "attempts": patch.Attempts, "nextRetryAt": patch.NextRetryAt,
					"lockedAt": patch.LockedAt, "updatedAt": patch.UpdatedAt,
				})
				require.NoError(t, err)
				_, err = tx.Exec(t.Context(), `ALTER TABLE event_outbox ENABLE TRIGGER USER`)
				require.NoError(t, err)
				require.NoError(t, tx.Commit(t.Context()))
			},
		}
	}
}

func TestPostgresStore_Contract(t *testing.T) {
	eventstest.RunStoreContract(t, harness(pgtest.New(t)))
}

// A pod from before eventId existed still inserts without one during a rolling deploy.
func TestPostgresStore_ClaimBatchGivesAnEntryWrittenWithoutAnEventIDOneOfItsOwn(t *testing.T) {
	db := pgtest.New(t)
	ctx := t.Context()
	consumer := "it-" + uuid.NewString()[:8]
	eventID := uuid.New()
	for range 2 {
		_, err := db.Primary().Exec(ctx, `INSERT INTO event_outbox (consumer, "eventType", payload, "occurredAt") VALUES (@c, 'it.resource.happened', '{}', NOW())`,
			pgx.NamedArgs{"c": consumer})
		require.NoError(t, err)
	}
	_, err := db.Primary().Exec(ctx, `INSERT INTO event_outbox (consumer, "eventType", payload, "occurredAt", "eventId") VALUES (@c, 'it.resource.happened', '{}', NOW(), @e)`,
		pgx.NamedArgs{"c": consumer, "e": eventID})
	require.NoError(t, err)

	claim, err := store.NewPostgres(pgtx.PoolConn(db)).ClaimBatch(ctx, consumer, 10)

	require.NoError(t, err)
	entries := claim.Entries()
	require.Len(t, entries, 3)
	require.Equal(t, eventID, entries[2].EventID())
	require.NotEqual(t, entries[0].EventID(), entries[1].EventID())
	require.NotEqual(t, uuid.Nil, entries[0].EventID())
}

func TestPostgresStore_InsertJoinsTheCallersTransaction(t *testing.T) {
	db := pgtest.New(t)
	ctx := t.Context()
	runner := pgtx.NewRunner(db, func(c pgtx.Conn) stores { return stores{outbox: store.NewPostgres(c)} })
	consumer := "it-" + uuid.NewString()[:8]
	event, err := models.NewEvent(models.Input{ID: uuid.New(), Type: "it.resource.happened", Data: map[string]string{}}, time.Now())
	require.NoError(t, err)

	rollback := runner.Run(ctx, func(ctx context.Context, st stores, _ *pgtx.Tx) error {
		require.NoError(t, st.outbox.Insert(ctx, []store.Delivery{{Consumer: consumer, Event: event}}))
		return context.Canceled
	})
	require.ErrorIs(t, rollback, context.Canceled)
	due, err := store.NewPostgres(pgtx.PoolConn(db)).FindDueConsumers(ctx, []string{consumer})
	require.NoError(t, err)
	require.Empty(t, due, "a rolled back write takes its events with it")

	require.NoError(t, runner.Run(ctx, func(ctx context.Context, st stores, _ *pgtx.Tx) error {
		return st.outbox.Insert(ctx, []store.Delivery{{Consumer: consumer, Event: event}})
	}))
	// Read on the primary: the replica of a test database is the primary, but keep the intent explicit.
	var count int
	require.NoError(t, db.Primary().QueryRow(ctx, `SELECT count(*) FROM event_outbox WHERE consumer = @c`, pgx.NamedArgs{"c": consumer}).Scan(&count))
	require.Equal(t, 1, count)
}
