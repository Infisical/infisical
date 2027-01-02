package auditlogstreamtest

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// DeliveryHarness is what the delivery store contract needs around the store under test.
type DeliveryHarness struct {
	Store store.DeliveryStore
	// Tx runs work on a store bound to one transaction.
	Tx pgtx.Runner[store.DeliveryStore]
	// NewStream makes a stream for deliveries to point at.
	NewStream    func(t *testing.T) store.StreamRef
	DeleteStream func(t *testing.T, streamID uuid.UUID)
	// Rows are a stream's rows in write order.
	Rows  func(t *testing.T, streamID uuid.UUID) []StoredDelivery
	Patch func(t *testing.T, id int64, patch DeliveryPatch)
}

const staleAfter = 10 * time.Minute

// RunDeliveryStoreContract checks a DeliveryStore. Cases follow the TS
// testing/stream-delivery-store-contract.ts.
func RunDeliveryStoreContract(t *testing.T, h *DeliveryHarness) {
	t.Helper()
	ctx := context.Background()

	newDelivery := func(stream store.StreamRef, eventID uuid.UUID) store.NewDelivery {
		payload := fmt.Sprintf(`{"id":%q,"createdAt":"2026-11-19T10:00:00.000Z","eventType":"contract.event"}`, eventID)
		return store.NewDelivery{StreamID: stream.StreamID, OrgID: stream.OrgID, EventID: eventID, Payload: []byte(payload)}
	}
	newDeliveries := func(stream store.StreamRef, count int) []store.NewDelivery {
		out := make([]store.NewDelivery, 0, count)
		for range count {
			out = append(out, newDelivery(stream, uuid.New()))
		}
		return out
	}
	insert := func(t *testing.T, deliveries ...store.NewDelivery) {
		t.Helper()
		require.NoError(t, h.Tx.Run(ctx, func(ctx context.Context, s store.DeliveryStore, _ *pgtx.Tx) error {
			return s.InsertMany(ctx, deliveries)
		}))
	}
	claim := func(t *testing.T, streamID uuid.UUID, limit int) []*models.Delivery {
		t.Helper()
		var claimed []*models.Delivery
		require.NoError(t, h.Tx.Run(ctx, func(ctx context.Context, s store.DeliveryStore, _ *pgtx.Tx) (err error) {
			claimed, err = s.ClaimBatch(ctx, streamID, limit)
			return err
		}))
		return claimed
	}
	settle := func(t *testing.T, deliveries []*models.Delivery) {
		t.Helper()
		require.NoError(t, h.Tx.Run(ctx, func(ctx context.Context, s store.DeliveryStore, _ *pgtx.Tx) error {
			return s.SaveOutcomes(ctx, deliveries)
		}))
	}
	ids := func(deliveries []*models.Delivery) []int64 {
		out := make([]int64, 0, len(deliveries))
		for _, d := range deliveries {
			out = append(out, d.ID())
		}
		return out
	}
	rowIDs := func(rows []StoredDelivery) []int64 {
		out := make([]int64, 0, len(rows))
		for i := range rows {
			out = append(out, rows[i].ID)
		}
		return out
	}
	at := func(when time.Time) *time.Time { return &when }

	t.Run("skips a payload the stream already holds, even once delivered, and keeps it for another stream", func(t *testing.T) {
		stream, other := h.NewStream(t), h.NewStream(t)
		eventID := uuid.New()
		insert(t, newDelivery(stream, eventID), newDelivery(stream, uuid.New()))
		claimed := claim(t, stream.StreamID, 10)
		for _, d := range claimed {
			d.MarkDelivered()
		}
		settle(t, claimed)

		insert(t, newDelivery(stream, eventID), newDelivery(other, eventID))

		stored := h.Rows(t, stream.StreamID)
		require.Len(t, stored, 2)
		for i := range stored {
			require.Equal(t, models.DeliveryDelivered, stored[i].Status)
		}
		others := h.Rows(t, other.StreamID)
		require.Len(t, others, 1)
		require.Equal(t, eventID, others[0].EventID)
		require.Equal(t, models.DeliveryPending, others[0].Status)
		require.Zero(t, others[0].Attempts)
	})

	t.Run("writes a batch larger than one chunk", func(t *testing.T) {
		stream := h.NewStream(t)
		insert(t, newDeliveries(stream, 1001)...)
		require.Len(t, h.Rows(t, stream.StreamID), 1001)
	})

	t.Run("hands each delivery to exactly one concurrent claimer and marks it processing", func(t *testing.T) {
		stream := h.NewStream(t)
		insert(t, newDeliveries(stream, 6)...)
		written := rowIDs(h.Rows(t, stream.StreamID))

		var wg sync.WaitGroup
		results := make([][]*models.Delivery, 2)
		errs := make([]error, 2)
		for i := range results {
			wg.Go(func() {
				errs[i] = h.Tx.Run(ctx, func(ctx context.Context, s store.DeliveryStore, _ *pgtx.Tx) (err error) {
					results[i], err = s.ClaimBatch(ctx, stream.StreamID, 3)
					return err
				})
			})
		}
		wg.Wait()
		require.NoError(t, errs[0])
		require.NoError(t, errs[1])

		claimed := append(ids(results[0]), ids(results[1])...)
		slices.Sort(claimed)
		slices.Sort(written)
		require.Equal(t, written, claimed)
		processing := h.Rows(t, stream.StreamID)
		for i := range processing {
			require.Equal(t, models.DeliveryProcessing, processing[i].Status)
			require.NotNil(t, processing[i].LockedAt)
		}
		require.Empty(t, claim(t, stream.StreamID, 10))
	})

	t.Run("claims the oldest due first, and nothing in backoff or of another stream", func(t *testing.T) {
		stream, other := h.NewStream(t), h.NewStream(t)
		insert(t, append(newDeliveries(stream, 3), newDelivery(other, uuid.New()))...)
		rows := h.Rows(t, stream.StreamID)
		waiting, later, earlier := rows[0], rows[1], rows[2]
		retry := models.DeliveryRetry
		h.Patch(t, waiting.ID, DeliveryPatch{Status: &retry, NextRetryAt: at(time.Now().Add(time.Hour))})
		h.Patch(t, earlier.ID, DeliveryPatch{NextRetryAt: at(time.Now().Add(-time.Hour))})

		first := claim(t, stream.StreamID, 1)
		rest := claim(t, stream.StreamID, 10)

		require.Equal(t, []int64{earlier.ID}, ids(first))
		require.JSONEq(t, string(earlier.Payload), string(first[0].Payload()))
		require.Equal(t, stream.StreamID, first[0].StreamID())
		require.Equal(t, stream.OrgID, first[0].OrgID())
		require.Equal(t, []int64{later.ID}, ids(rest))
	})

	t.Run("keeps delivered rows, retries failed ones after a backoff and deletes dropped ones", func(t *testing.T) {
		stream := h.NewStream(t)
		insert(t, newDeliveries(stream, 3)...)
		lastAttempt := models.MaxDeliveryAttempts - 1
		h.Patch(t, h.Rows(t, stream.StreamID)[2].ID, DeliveryPatch{Attempts: &lastAttempt})
		// A claim's order is not defined, so the rows are told apart by id.
		claimed := claim(t, stream.StreamID, 10)
		slices.SortFunc(claimed, func(a, b *models.Delivery) int { return int(a.ID() - b.ID()) })
		sent, failed, dropped := claimed[0], claimed[1], claimed[2]
		sent.MarkDelivered()
		failed.RecordFailedAttempt("upstream failure")
		dropped.RecordFailedAttempt("upstream failure")

		settle(t, claimed)

		stored := h.Rows(t, stream.StreamID)
		require.Equal(t, []int64{sent.ID(), failed.ID()}, rowIDs(stored))
		require.Equal(t, models.DeliveryDelivered, stored[0].Status)
		require.Nil(t, stored[0].LockedAt)
		require.Equal(t, models.DeliveryRetry, stored[1].Status)
		require.Equal(t, 1, stored[1].Attempts)
		require.Nil(t, stored[1].LockedAt)
		require.True(t, stored[1].NextRetryAt.After(time.Now().Add(20*time.Second)))
		require.Empty(t, claim(t, stream.StreamID, 10))
	})

	t.Run("hands an expired claim back at once with an attempt spent", func(t *testing.T) {
		stream := h.NewStream(t)
		insert(t, newDeliveries(stream, 2)...)
		stale := claim(t, stream.StreamID, 10)[0]
		h.Patch(t, stale.ID(), DeliveryPatch{LockedAt: at(time.Now().Add(-staleAfter - time.Hour))})

		var expired []*models.Delivery
		require.NoError(t, h.Tx.Run(ctx, func(ctx context.Context, s store.DeliveryStore, _ *pgtx.Tx) error {
			locked, err := s.LockStaleClaims(ctx, staleAfter, 100)
			if err != nil {
				return err
			}
			for _, d := range locked {
				if d.StreamID() == stream.StreamID {
					d.ExpireClaim()
					expired = append(expired, d)
				}
			}
			return s.SaveOutcomes(ctx, expired)
		}))

		require.Equal(t, []int64{stale.ID()}, ids(expired))
		reclaimed := claim(t, stream.StreamID, 10)
		require.Equal(t, []int64{stale.ID()}, ids(reclaimed))
		require.Equal(t, 1, reclaimed[0].Attempts())
	})

	t.Run("lists only existing streams with a delivery due", func(t *testing.T) {
		due, waiting, deleted := h.NewStream(t), h.NewStream(t), h.NewStream(t)
		insert(t, newDelivery(due, uuid.New()), newDelivery(waiting, uuid.New()), newDelivery(deleted, uuid.New()))
		retry := models.DeliveryRetry
		h.Patch(t, h.Rows(t, waiting.StreamID)[0].ID, DeliveryPatch{Status: &retry, NextRetryAt: at(time.Now().Add(time.Hour))})
		h.DeleteStream(t, deleted.StreamID)

		overdue, err := h.Store.ListStreamsWithOverdueDeliveries(ctx, pgtx.Primary)
		require.NoError(t, err)

		var mine []store.StreamRef
		for _, ref := range overdue {
			if ref.StreamID == due.StreamID || ref.StreamID == waiting.StreamID || ref.StreamID == deleted.StreamID {
				mine = append(mine, ref)
			}
		}
		require.Equal(t, []store.StreamRef{due}, mine)
	})

	t.Run("deletes delivered rows past the retention, a batch at a time", func(t *testing.T) {
		stream := h.NewStream(t)
		insert(t, newDeliveries(stream, 4)...)
		claimed := claim(t, stream.StreamID, 3)
		for _, d := range claimed {
			d.MarkDelivered()
		}
		settle(t, claimed)
		rows := h.Rows(t, stream.StreamID)
		hourAgo := at(time.Now().Add(-time.Hour))
		for _, id := range []int64{rows[0].ID, rows[1].ID, rows[3].ID} {
			h.Patch(t, id, DeliveryPatch{UpdatedAt: hourAgo})
		}

		first, err := h.Store.DeleteDeliveredOlderThan(ctx, 15*time.Minute, 1)
		require.NoError(t, err)
		second, err := h.Store.DeleteDeliveredOlderThan(ctx, 15*time.Minute, 10)
		require.NoError(t, err)

		require.Equal(t, []int{1, 1}, []int{first, second})
		require.Equal(t, []int64{rows[2].ID, rows[3].ID}, rowIDs(h.Rows(t, stream.StreamID)))
	})

	t.Run("deletes a deleted stream's rows, a batch at a time, and keeps a live stream's", func(t *testing.T) {
		// Orphans other cases left behind would be counted here.
		for {
			var cleared int
			require.NoError(t, h.Tx.Run(ctx, func(ctx context.Context, s store.DeliveryStore, _ *pgtx.Tx) (err error) {
				cleared, err = s.DeleteOrphanedBatch(ctx, 1000)
				return err
			}))
			if cleared == 0 {
				break
			}
		}
		live, gone := h.NewStream(t), h.NewStream(t)
		insert(t, append(newDeliveries(live, 2), newDeliveries(gone, 3)...)...)
		h.DeleteStream(t, gone.StreamID)

		counts := make([]int, 0, 2)
		for _, batchSize := range []int{2, 10} {
			require.NoError(t, h.Tx.Run(ctx, func(ctx context.Context, s store.DeliveryStore, _ *pgtx.Tx) error {
				deleted, err := s.DeleteOrphanedBatch(ctx, batchSize)
				counts = append(counts, deleted)
				return err
			}))
		}

		require.Equal(t, []int{2, 1}, counts)
		require.Empty(t, h.Rows(t, gone.StreamID))
		require.Len(t, h.Rows(t, live.StreamID), 2)
	})
}
