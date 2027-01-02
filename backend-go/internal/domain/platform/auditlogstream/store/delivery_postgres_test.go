//go:build integration

package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	auditlogstreamtest "github.com/infisical/api/internal/domain/platform/auditlogstream/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresDeliveryStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	ctx := context.Background()
	conn := pgtx.PoolConn(db)
	streams := store.NewPostgres(conn)

	auditlogstreamtest.RunDeliveryStoreContract(t, &auditlogstreamtest.DeliveryHarness{
		Store: store.NewDeliveryPostgres(conn),
		Tx:    pgtx.NewRunner(db, store.NewDeliveryPostgres),
		NewStream: func(t *testing.T) store.StreamRef {
			t.Helper()
			orgID := uuid.New()
			_, err := db.Primary().Exec(ctx, `INSERT INTO organizations (id, name, slug) VALUES ($1, 'Acme', $2)`, orgID, "acme-"+orgID.String())
			require.NoError(t, err)
			stream, err := streams.Insert(ctx, models.NewStream(&models.NewStreamInput{
				OrgID: orgID, Provider: models.ProviderDatadog, EncryptedCredentials: []byte("sealed"), Now: time.Now(),
			}))
			require.NoError(t, err)
			return store.StreamRef{StreamID: stream.ID(), OrgID: stream.OrgID(), Provider: string(stream.Provider())}
		},
		DeleteStream: func(t *testing.T, streamID uuid.UUID) {
			t.Helper()
			_, err := streams.DeleteByID(ctx, streamID)
			require.NoError(t, err)
		},
		Rows: func(t *testing.T, streamID uuid.UUID) []auditlogstreamtest.StoredDelivery {
			t.Helper()
			rows, err := db.Primary().Query(ctx, `
				SELECT id, "streamId", "orgId", "auditLogId", payload, status, attempts, "nextRetryAt", "lockedAt", "updatedAt"
				FROM audit_log_stream_outbox WHERE "streamId" = $1 ORDER BY id`, streamID)
			require.NoError(t, err)
			stored, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (auditlogstreamtest.StoredDelivery, error) {
				var d auditlogstreamtest.StoredDelivery
				return d, row.Scan(&d.ID, &d.StreamID, &d.OrgID, &d.EventID, &d.Payload, &d.Status, &d.Attempts, &d.NextRetryAt, &d.LockedAt, &d.UpdatedAt)
			})
			require.NoError(t, err)
			return stored
		},
		Patch: func(t *testing.T, id int64, patch auditlogstreamtest.DeliveryPatch) {
			t.Helper()
			// The updatedAt trigger overwrites the column on UPDATE, so it is off while a test sets it.
			tx, err := db.Primary().Begin(ctx)
			require.NoError(t, err)
			defer func() { _ = tx.Rollback(ctx) }()
			_, err = tx.Exec(ctx, `SET LOCAL session_replication_role = replica`)
			require.NoError(t, err)
			_, err = tx.Exec(ctx, `
				UPDATE audit_log_stream_outbox SET
					status = COALESCE($2, status), attempts = COALESCE($3, attempts), "nextRetryAt" = COALESCE($4, "nextRetryAt"),
					"lockedAt" = COALESCE($5, "lockedAt"), "updatedAt" = COALESCE($6, "updatedAt")
				WHERE id = $1`, id, (*string)(patch.Status), patch.Attempts, patch.NextRetryAt, patch.LockedAt, patch.UpdatedAt)
			require.NoError(t, err)
			require.NoError(t, tx.Commit(ctx))
		},
	})
}
