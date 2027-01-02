package eventstest

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/domain/platform/events/store"
)

// Patch moves a stored row in time, or into a state only another worker could
// have put it in. Nil fields are left alone.
type Patch struct {
	Status      *models.Status
	Attempts    *int
	NextRetryAt *time.Time
	LockedAt    *time.Time
	UpdatedAt   *time.Time
}

// Harness is what the contract needs around a store.
type Harness struct {
	Store store.Store
	// InTx runs work on a store bound to one transaction.
	InTx func(t *testing.T, work func(s store.Store) error)
	// Rows returns a consumer's rows in write order.
	Rows  func(t *testing.T, consumer string) []Row
	Patch func(t *testing.T, id int64, patch Patch)
}

const staleAfter = 10 * time.Minute

func newConsumer() string { return "contract-" + uuid.NewString()[:8] }

func delivery(t *testing.T, consumer string, eventID uuid.UUID) store.Delivery {
	t.Helper()
	return deliveryAt(t, consumer, eventID, time.Time{})
}

func deliveryAt(t *testing.T, consumer string, eventID uuid.UUID, occurredAt time.Time) store.Delivery {
	t.Helper()
	event, err := models.NewEvent(models.Input{
		ID: eventID, Type: "contract.resource.happened", Data: map[string]string{"resourceId": "res-1"}, Time: occurredAt,
	}, time.Now())
	require.NoError(t, err)
	return store.Delivery{Consumer: consumer, Event: event}
}

func deliveries(t *testing.T, consumer string, count int) []store.Delivery {
	t.Helper()
	out := make([]store.Delivery, count)
	for i := range out {
		out[i] = delivery(t, consumer, uuid.New())
	}
	return out
}

func expireStaleClaims(t *testing.T, h Harness) []*models.Entry {
	t.Helper()
	var stale []*models.Entry
	h.InTx(t, func(s store.Store) error {
		found, err := s.LockStaleClaims(t.Context(), staleAfter, 100)
		if err != nil {
			return err
		}
		for _, entry := range found {
			entry.ExpireClaim()
		}
		stale = found
		return s.SaveExpired(t.Context(), found)
	})
	return stale
}

func saveSettled(t *testing.T, h Harness, claim *models.Claim) int {
	t.Helper()
	var saved int
	h.InTx(t, func(s store.Store) error {
		var err error
		saved, err = s.SaveSettled(t.Context(), claim)
		return err
	})
	return saved
}

func ptr[T any](v T) *T { return &v }

func ids(entries []*models.Entry) []int64 {
	out := make([]int64, len(entries))
	for i, entry := range entries {
		out[i] = entry.ID()
	}
	return out
}

// RunStoreContract is the behavior every store.Store must have. setup returns
// a harness over an empty outbox: pruning and the stale sweep touch every
// consumer's rows, so cases cannot share one.
func RunStoreContract(t *testing.T, setup func(t *testing.T) Harness) {
	t.Helper()
	hourAgo := func() time.Time { return time.Now().Add(-time.Hour) }

	t.Run("drops an event a consumer already has and keeps it for another consumer", func(t *testing.T) {
		h := setup(t)
		ctx := t.Context()
		mine, other := newConsumer(), newConsumer()
		eventID := uuid.New()
		require.NoError(t, h.Store.Insert(ctx, []store.Delivery{delivery(t, mine, eventID), delivery(t, mine, uuid.New()), delivery(t, mine, uuid.New())}))

		require.NoError(t, h.Store.Insert(ctx, []store.Delivery{delivery(t, mine, eventID), delivery(t, other, eventID)}))

		stored := h.Rows(t, mine)
		require.Len(t, stored, 3)
		sameEvent := 0
		for _, r := range stored {
			if r.EventID == eventID {
				sameEvent++
			}
		}
		require.Equal(t, 1, sameEvent)
		require.Equal(t, models.StatusPending, stored[0].Status)
		require.Zero(t, stored[0].Attempts)
		require.Nil(t, stored[0].LockToken)
		require.Len(t, h.Rows(t, other), 1)
	})

	t.Run("writes a large batch in one transaction", func(t *testing.T) {
		h := setup(t)
		consumer := newConsumer()
		h.InTx(t, func(s store.Store) error { return s.Insert(t.Context(), deliveries(t, consumer, 1001)) })
		require.Len(t, h.Rows(t, consumer), 1001)
	})

	t.Run("hands each entry to exactly one concurrent claimer in write order", func(t *testing.T) {
		h := setup(t)
		ctx := t.Context()
		consumer := newConsumer()
		require.NoError(t, h.Store.Insert(ctx, deliveries(t, consumer, 6)))
		rows := h.Rows(t, consumer)
		written := make([]int64, 0, len(rows))
		for _, r := range rows {
			written = append(written, r.ID)
		}

		claims := make([]*models.Claim, 2)
		errs := make([]error, 2)
		var claimers sync.WaitGroup
		for i := range claims {
			claimers.Go(func() { claims[i], errs[i] = h.Store.ClaimBatch(context.WithoutCancel(ctx), consumer, 3) })
		}
		claimers.Wait()
		require.NoError(t, errs[0])
		require.NoError(t, errs[1])

		idsA, idsB := claims[0].EntryIDs(), claims[1].EntryIDs()
		require.ElementsMatch(t, written, append(append([]int64{}, idsA...), idsB...))
		require.IsIncreasing(t, idsA)
		require.IsIncreasing(t, idsB)
		require.NotEqual(t, claims[0].LockToken(), claims[1].LockToken())
		for _, r := range h.Rows(t, consumer) {
			require.Equal(t, models.StatusProcessing, r.Status)
			require.NotNil(t, r.LockedAt)
			require.Contains(t, []uuid.UUID{claims[0].LockToken(), claims[1].LockToken()}, *r.LockToken)
		}
		again, err := h.Store.ClaimBatch(ctx, consumer, 10)
		require.NoError(t, err)
		require.True(t, again.IsEmpty())
	})

	t.Run("does not claim an entry inside its backoff window or another consumer's", func(t *testing.T) {
		h := setup(t)
		ctx := t.Context()
		consumer, other := newConsumer(), newConsumer()
		require.NoError(t, h.Store.Insert(ctx, append(deliveries(t, consumer, 2), delivery(t, other, uuid.New()))))
		rows := h.Rows(t, consumer)
		waiting, due := rows[0], rows[1]
		h.Patch(t, waiting.ID, Patch{Status: ptr(models.StatusRetry), NextRetryAt: ptr(time.Now().Add(time.Hour))})

		claim, err := h.Store.ClaimBatch(ctx, consumer, 10)

		require.NoError(t, err)
		require.Equal(t, []int64{due.ID}, claim.EntryIDs())
		entry := claim.Entries()[0]
		require.Equal(t, consumer, entry.Consumer())
		require.Equal(t, due.EventID, entry.EventID())
		require.Equal(t, "contract.resource.happened", entry.EventType())
		require.JSONEq(t, `{"resourceId":"res-1"}`, string(entry.Payload()))
		require.Equal(t, models.StatusProcessing, entry.Status())
		require.Zero(t, entry.Attempts())
	})

	t.Run("saves every outcome of a settled batch and releases the claim", func(t *testing.T) {
		h := setup(t)
		ctx := t.Context()
		consumer := newConsumer()
		require.NoError(t, h.Store.Insert(ctx, deliveries(t, consumer, 3)))
		claim, err := h.Store.ClaimBatch(ctx, consumer, 10)
		require.NoError(t, err)
		entries := claim.Entries()
		entries[0].Settle(&models.Result{Status: models.ResultDelivered})
		entries[1].Settle(&models.Result{Status: models.ResultRetry, Error: "slack 502"})
		entries[2].Settle(&models.Result{Status: models.ResultFailed, Error: "bad payload"})

		saved := saveSettled(t, h, claim)

		require.Equal(t, 3, saved)
		rows := h.Rows(t, consumer)
		delivered, retry, failed := rows[0], rows[1], rows[2]
		require.Equal(t, models.StatusDelivered, delivered.Status)
		require.Zero(t, delivered.Attempts)
		require.Nil(t, delivered.LockedAt)
		require.Nil(t, delivered.LockToken)
		require.Equal(t, models.StatusRetry, retry.Status)
		require.Equal(t, 1, retry.Attempts)
		require.Equal(t, "slack 502", *retry.LastError)
		require.Nil(t, retry.LockedAt)
		require.True(t, retry.NextRetryAt.After(time.Now().Add(20*time.Second)))
		require.Equal(t, models.StatusFailed, failed.Status)
		require.Equal(t, 1, failed.Attempts)
		require.Equal(t, "bad payload", *failed.LastError)
		due, err := h.Store.FindDueConsumers(ctx, []string{consumer})
		require.NoError(t, err)
		require.Empty(t, due)
	})

	t.Run("names each consumer with due entries once and ignores consumers not asked for", func(t *testing.T) {
		h := setup(t)
		ctx := t.Context()
		asked, notAsked, idle := newConsumer(), newConsumer(), newConsumer()
		require.NoError(t, h.Store.Insert(ctx, append(deliveries(t, asked, 3), delivery(t, notAsked, uuid.New()))))

		due, err := h.Store.FindDueConsumers(ctx, []string{asked, idle})

		require.NoError(t, err)
		require.Equal(t, []string{asked}, due)
		none, err := h.Store.FindDueConsumers(ctx, nil)
		require.NoError(t, err)
		require.Empty(t, none)
	})

	t.Run("backs a stale claim off, fails an exhausted one and leaves a live one alone", func(t *testing.T) {
		h := setup(t)
		ctx := t.Context()
		consumer := newConsumer()
		require.NoError(t, h.Store.Insert(ctx, deliveries(t, consumer, 3)))
		claim, err := h.Store.ClaimBatch(ctx, consumer, 10)
		require.NoError(t, err)
		entries := claim.Entries()
		h.Patch(t, entries[1].ID(), Patch{LockedAt: ptr(hourAgo())})
		h.Patch(t, entries[2].ID(), Patch{LockedAt: ptr(hourAgo()), Attempts: ptr(models.MaxAttempts - 1)})

		expired := expireStaleClaims(t, h)

		require.Equal(t, []int64{entries[1].ID(), entries[2].ID()}, ids(expired))
		rows := h.Rows(t, consumer)
		live, retried, failed := rows[0], rows[1], rows[2]
		require.Equal(t, models.StatusProcessing, live.Status)
		require.Equal(t, models.StatusRetry, retried.Status)
		require.Equal(t, 1, retried.Attempts)
		require.Nil(t, retried.LockedAt)
		require.Nil(t, retried.LockToken)
		require.Contains(t, *retried.LastError, "claim went stale")
		require.True(t, retried.NextRetryAt.After(time.Now().Add(20*time.Second)))
		require.Equal(t, models.StatusFailed, failed.Status)
		require.Equal(t, models.MaxAttempts, failed.Attempts)
	})

	t.Run("ignores a late result for a claim the sweeper already handed back", func(t *testing.T) {
		h := setup(t)
		ctx := t.Context()
		consumer := newConsumer()
		require.NoError(t, h.Store.Insert(ctx, deliveries(t, consumer, 1)))
		claim, err := h.Store.ClaimBatch(ctx, consumer, 10)
		require.NoError(t, err)
		h.Patch(t, claim.Entries()[0].ID(), Patch{LockedAt: ptr(hourAgo())})
		expireStaleClaims(t, h)
		claim.Entries()[0].Settle(&models.Result{Status: models.ResultDelivered})

		saved := saveSettled(t, h, claim)

		require.Zero(t, saved)
		rows := h.Rows(t, consumer)
		require.Equal(t, models.StatusRetry, rows[0].Status)
		require.Equal(t, 1, rows[0].Attempts)
	})

	// The race the token exists for: the sweeper recycles a claim, another worker picks the entry up, then the
	// first worker reports late. Both claims look 'processing', so only the token stops the late result from
	// overwriting the new owner's.
	t.Run("leaves an entry alone once another worker has reclaimed it", func(t *testing.T) {
		h := setup(t)
		ctx := t.Context()
		consumer := newConsumer()
		require.NoError(t, h.Store.Insert(ctx, deliveries(t, consumer, 1)))
		first, err := h.Store.ClaimBatch(ctx, consumer, 10)
		require.NoError(t, err)
		id := first.Entries()[0].ID()
		h.Patch(t, id, Patch{LockedAt: ptr(hourAgo())})
		expireStaleClaims(t, h)
		h.Patch(t, id, Patch{NextRetryAt: ptr(time.Now().Add(-time.Second))})
		second, err := h.Store.ClaimBatch(ctx, consumer, 10)
		require.NoError(t, err)
		require.Len(t, second.Entries(), 1)
		first.Entries()[0].Settle(&models.Result{Status: models.ResultDelivered})
		second.Entries()[0].Settle(&models.Result{Status: models.ResultDelivered})

		late := saveSettled(t, h, first)

		require.Zero(t, late)
		rows := h.Rows(t, consumer)
		require.Equal(t, models.StatusProcessing, rows[0].Status)
		require.Equal(t, second.LockToken(), *rows[0].LockToken)
		require.Equal(t, 1, saveSettled(t, h, second))
		rows = h.Rows(t, consumer)
		require.Equal(t, models.StatusDelivered, rows[0].Status)
		require.Nil(t, rows[0].LockToken)
	})

	t.Run("refreshes only the entries a claim still holds", func(t *testing.T) {
		h := setup(t)
		ctx := t.Context()
		consumer := newConsumer()
		require.NoError(t, h.Store.Insert(ctx, deliveries(t, consumer, 2)))
		claim, err := h.Store.ClaimBatch(ctx, consumer, 10)
		require.NoError(t, err)
		held, released := claim.Entries()[0], claim.Entries()[1]
		h.Patch(t, held.ID(), Patch{LockedAt: ptr(hourAgo())})
		h.Patch(t, released.ID(), Patch{LockedAt: ptr(hourAgo())})
		released.Settle(&models.Result{Status: models.ResultDelivered})
		saveSettled(t, h, models.RestoreClaim(claim.LockToken(), []*models.Entry{released}))

		require.NoError(t, h.Store.ExtendClaim(ctx, claim))

		rows := h.Rows(t, consumer)
		require.True(t, rows[0].LockedAt.After(time.Now().Add(-time.Minute)))
		require.Nil(t, rows[1].LockedAt)
	})

	// Otherwise a late heartbeat from the old owner keeps the new claim looking fresh, and the sweeper never
	// recovers it if that worker is really gone.
	t.Run("does not refresh a claim another worker now holds", func(t *testing.T) {
		h := setup(t)
		ctx := t.Context()
		consumer := newConsumer()
		require.NoError(t, h.Store.Insert(ctx, deliveries(t, consumer, 1)))
		first, err := h.Store.ClaimBatch(ctx, consumer, 10)
		require.NoError(t, err)
		id := first.Entries()[0].ID()
		longAgo := hourAgo().Truncate(time.Millisecond)
		h.Patch(t, id, Patch{LockedAt: &longAgo})
		expireStaleClaims(t, h)
		h.Patch(t, id, Patch{NextRetryAt: ptr(time.Now().Add(-time.Second))})
		second, err := h.Store.ClaimBatch(ctx, consumer, 10)
		require.NoError(t, err)
		h.Patch(t, id, Patch{LockedAt: &longAgo})

		require.NoError(t, h.Store.ExtendClaim(ctx, first))

		stored := h.Rows(t, consumer)[0]
		require.True(t, stored.LockedAt.Equal(longAgo))
		require.Equal(t, second.LockToken(), *stored.LockToken)
	})

	t.Run("prunes only terminal entries past their retention, in bounded batches", func(t *testing.T) {
		h := setup(t)
		ctx := t.Context()
		consumer := newConsumer()
		require.NoError(t, h.Store.Insert(ctx, deliveries(t, consumer, 5)))
		rows := h.Rows(t, consumer)
		old := time.Now().Add(-48 * time.Hour)
		h.Patch(t, rows[0].ID, Patch{Status: ptr(models.StatusDelivered), UpdatedAt: &old})
		h.Patch(t, rows[1].ID, Patch{Status: ptr(models.StatusDelivered), UpdatedAt: &old})
		h.Patch(t, rows[2].ID, Patch{Status: ptr(models.StatusFailed), UpdatedAt: &old})
		h.Patch(t, rows[3].ID, Patch{UpdatedAt: &old})
		h.Patch(t, rows[4].ID, Patch{Status: ptr(models.StatusDelivered), UpdatedAt: ptr(time.Now())})
		deliveredBefore, failedBefore := time.Now().Add(-24*time.Hour), time.Now().Add(-30*24*time.Hour)

		firstBatch, err := h.Store.DeleteTerminalOlderThan(ctx, deliveredBefore, failedBefore, 1)
		require.NoError(t, err)
		rest, err := h.Store.DeleteTerminalOlderThan(ctx, deliveredBefore, failedBefore, 100)
		require.NoError(t, err)

		require.Equal(t, []int{1, 1}, []int{firstBatch, rest})
		left := h.Rows(t, consumer)
		remaining := make([]int64, 0, len(left))
		for _, r := range left {
			remaining = append(remaining, r.ID)
		}
		require.Equal(t, []int64{rows[2].ID, rows[3].ID, rows[4].ID}, remaining)
	})

	t.Run("reports how long each consumer's oldest undelivered entry has waited", func(t *testing.T) {
		h := setup(t)
		ctx := t.Context()
		consumer := newConsumer()
		require.NoError(t, h.Store.Insert(ctx, []store.Delivery{
			deliveryAt(t, consumer, uuid.New(), time.Now().Add(-2*time.Hour)),
			deliveryAt(t, consumer, uuid.New(), time.Now().Add(-3*time.Hour)),
		}))
		h.Patch(t, h.Rows(t, consumer)[1].ID, Patch{Status: ptr(models.StatusDelivered)})

		ages, err := h.Store.FindOldestPendingAges(ctx)

		require.NoError(t, err)
		var mine []store.PendingAge
		for _, age := range ages {
			if age.Consumer == consumer {
				mine = append(mine, age)
			}
		}
		require.Len(t, mine, 1)
		require.Greater(t, mine[0].Age, 114*time.Minute)
		require.Less(t, mine[0].Age, 126*time.Minute)
	})
}

// NewFakeHarness is the contract harness over a fresh FakeStore.
func NewFakeHarness(*testing.T) Harness {
	fake := NewFakeStore()
	return Harness{
		Store: fake,
		InTx: func(t *testing.T, work func(s store.Store) error) {
			t.Helper()
			require.NoError(t, work(fake))
		},
		Rows: func(_ *testing.T, consumer string) []Row { return fake.All(consumer) },
		Patch: func(_ *testing.T, id int64, patch Patch) {
			fake.Patch(id, func(r *Row) {
				if patch.Status != nil {
					r.Status = *patch.Status
				}
				if patch.Attempts != nil {
					r.Attempts = *patch.Attempts
				}
				if patch.NextRetryAt != nil {
					r.NextRetryAt = *patch.NextRetryAt
				}
				if patch.LockedAt != nil {
					r.LockedAt = patch.LockedAt
				}
				if patch.UpdatedAt != nil {
					r.UpdatedAt = *patch.UpdatedAt
				}
			})
		},
	}
}
