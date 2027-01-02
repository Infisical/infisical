package service_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/domain/platform/events/service"
	"github.com/infisical/api/internal/domain/platform/events/store"
	eventstest "github.com/infisical/api/internal/domain/platform/events/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

const eventType = "approval.workflow.request_opened"

type logBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *logBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *logBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func (b *logBuffer) logger() *slog.Logger { return slog.New(slog.NewTextHandler(b, nil)) }

func makeEvent() models.Input {
	return models.Input{ID: uuid.New(), Type: eventType, Data: map[string]any{"targetIds": []string{"t-1"}}}
}

func makeEvents(count int) []models.Input {
	events := make([]models.Input, count)
	for i := range events {
		events[i] = makeEvent()
	}
	return events
}

// requiresTargets is the consumer's data rule: at least one target id.
func requiresTargets(_ string, data json.RawMessage) error {
	var payload struct {
		TargetIDs []string `json:"targetIds"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return err
	}
	if len(payload.TargetIDs) == 0 {
		return errors.New("targetIds Array must contain at least 1 element(s)")
	}
	return nil
}

func alertConsumer() *eventstest.FakeConsumer {
	return &eventstest.FakeConsumer{
		ConsumerName: "alert",
		Subscribes:   func(t string) bool { return t == eventType },
		Validate:     requiresTargets,
	}
}

func retryAll(message string) func(context.Context, []service.Event) ([]models.Result, error) {
	return func(_ context.Context, events []service.Event) ([]models.Result, error) {
		results := make([]models.Result, len(events))
		for i, event := range events {
			results[i] = models.Result{EventID: event.ID, Status: models.ResultRetry, Error: message}
		}
		return results, nil
	}
}

func buildWithPending(t *testing.T, consumer *eventstest.FakeConsumer, count int, opts eventstest.Options) *eventstest.Events {
	t.Helper()
	opts.Consumers = []service.Consumer{consumer}
	built := eventstest.Build(t, opts)
	require.NoError(t, built.Service.Emit(t.Context(), makeEvents(count)))
	return built
}

// --- emit ---

func TestEmit_WritesOneEntryPerSubscribingConsumerAndNoneForANonSubscriber(t *testing.T) {
	audit := &eventstest.FakeConsumer{ConsumerName: "audit"}
	other := &eventstest.FakeConsumer{ConsumerName: "other", Subscribes: func(string) bool { return false }}
	built := eventstest.Build(t, eventstest.Options{Consumers: []service.Consumer{alertConsumer(), audit, other}})
	event := makeEvent()

	require.NoError(t, built.Service.Emit(t.Context(), []models.Input{event}))

	rows := built.Store.All("")
	require.Len(t, rows, 2)
	require.Equal(t, []string{"alert", "audit"}, []string{rows[0].Consumer, rows[1].Consumer})
	require.Equal(t, event.ID, rows[0].EventID, "every consumer's entry shares the event's id")
	require.Equal(t, event.ID, rows[1].EventID)
	require.Empty(t, built.Store.All("other"))
}

func TestEmit_WritesManyEventsInTheOrderGiven(t *testing.T) {
	built := eventstest.Build(t, eventstest.Options{Consumers: []service.Consumer{alertConsumer()}})
	events := makeEvents(5)

	require.NoError(t, built.Service.Emit(t.Context(), events))

	rows := built.Store.All("alert")
	require.Len(t, rows, 5)
	for i, row := range rows {
		require.Equal(t, events[i].ID, row.EventID)
	}
}

type failingStore struct {
	store.Store
	insertErr error
	inserts   atomic.Int32
	saveErrs  atomic.Int32
	saveCalls atomic.Int32
}

func (s *failingStore) Insert(ctx context.Context, deliveries []store.Delivery) error {
	s.inserts.Add(1)
	if s.insertErr != nil {
		return s.insertErr
	}
	return s.Store.Insert(ctx, deliveries)
}

func (s *failingStore) SaveSettled(ctx context.Context, claim *models.Claim) (int, error) {
	s.saveCalls.Add(1)
	if s.saveErrs.Load() > 0 {
		s.saveErrs.Add(-1)
		return 0, errors.New("connection reset")
	}
	return s.Store.SaveSettled(ctx, claim)
}

func TestEmit_DoesNotTouchTheStoreWhenNoConsumerHandlesTheType(t *testing.T) {
	wrapped := &failingStore{Store: eventstest.NewFakeStore()}
	built := eventstest.Build(t, eventstest.Options{Consumers: []service.Consumer{alertConsumer()}, Store: wrapped})
	event := makeEvent()
	event.Type = "nobody.listens.here"

	require.NoError(t, built.Service.Emit(t.Context(), []models.Input{event}))
	require.Zero(t, wrapped.inserts.Load())
}

func requireRejected(t *testing.T, err error) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, http.StatusInternalServerError, apiErr.Status)
	require.Equal(t, "Infisical could not record an event for this change, so the change was not saved. Contact support and include the request ID.", apiErr.Message)
}

func TestEmit_RefusesDataAConsumerRejects(t *testing.T) {
	built := eventstest.Build(t, eventstest.Options{Consumers: []service.Consumer{alertConsumer()}})
	event := makeEvent()
	event.Data = map[string]any{"targetIds": []string{}}

	err := built.Service.Emit(t.Context(), []models.Input{event})

	requireRejected(t, err)
	require.Empty(t, built.Store.All(""))
	require.Equal(t, []eventstest.Rejection{{EventType: eventType, Reason: models.RejectionDataRejected, Consumer: "alert"}}, built.Metrics.Rejections)
}

func TestEmit_RefusesOversizedDataAndWritesNoneOfTheBatch(t *testing.T) {
	built := eventstest.Build(t, eventstest.Options{Consumers: []service.Consumer{alertConsumer()}})
	oversized := makeEvent()
	oversized.Data = map[string]any{"targetIds": []string{"t"}, "blob": strings.Repeat("x", models.MaxPayloadBytes)}

	err := built.Service.Emit(t.Context(), []models.Input{makeEvent(), oversized, makeEvent()})

	requireRejected(t, err)
	require.Empty(t, built.Store.All(""), "one refused event refuses the whole emit")
	require.Equal(t, models.RejectionDataTooLarge, built.Metrics.Rejections[0].Reason)
}

func TestEmit_LetsAFailingInsertReachTheCaller(t *testing.T) {
	down := errors.New("db down")
	wrapped := &failingStore{Store: eventstest.NewFakeStore(), insertErr: down}
	built := eventstest.Build(t, eventstest.Options{Consumers: []service.Consumer{alertConsumer()}, Store: wrapped})

	require.ErrorIs(t, built.Service.Emit(t.Context(), makeEvents(1)), down)
}

func TestEmitIn_KeepsTheEventsOnCommitAndDropsThemOnRollback(t *testing.T) {
	built := eventstest.Build(t, eventstest.Options{Consumers: []service.Consumer{alertConsumer()}})
	ctx := t.Context()

	require.NoError(t, built.Tx.Run(ctx, func(ctx context.Context, _ service.Stores, tx *pgtx.Tx) error {
		return built.Service.EmitIn(ctx, tx, makeEvents(1))
	}))
	require.Len(t, built.Store.All("alert"), 1)

	rolledBack := errors.New("the caller's write failed")
	err := built.Tx.Run(ctx, func(ctx context.Context, _ service.Stores, tx *pgtx.Tx) error {
		require.NoError(t, built.Service.EmitIn(ctx, tx, makeEvents(2)))
		return rolledBack
	})
	require.ErrorIs(t, err, rolledBack)
	require.Len(t, built.Store.All("alert"), 1)
}

func TestEmitIn_RefusesAMalformedEventFailingTheCallersTransaction(t *testing.T) {
	built := eventstest.Build(t, eventstest.Options{Consumers: []service.Consumer{alertConsumer()}})
	bad := makeEvent()
	bad.Type = "Not A Key"

	err := built.Tx.Run(t.Context(), func(ctx context.Context, _ service.Stores, tx *pgtx.Tx) error {
		return built.Service.EmitIn(ctx, tx, []models.Input{makeEvent(), bad})
	})

	requireRejected(t, err)
	require.Empty(t, built.Store.All(""))
	require.Equal(t, models.RejectionInvalidEvent, built.Metrics.Rejections[0].Reason)
}

// --- registry ---

func TestRegisterConsumer_RefusesADuplicateNameAndALateConsumer(t *testing.T) {
	built := eventstest.Build(t, eventstest.Options{Consumers: []service.Consumer{alertConsumer()}})

	require.ErrorContains(t, built.Service.RegisterConsumer(alertConsumer()), "already registered under the name 'alert'")

	require.NoError(t, built.Service.Start())
	t.Cleanup(built.Service.Stop)
	err := built.Service.RegisterConsumer(&eventstest.FakeConsumer{ConsumerName: "late"})
	require.ErrorContains(t, err, "was registered after the events module started")
}

// --- drain ---

func TestDrain_DeliversWhatIsWaitingAndStopsWhenNothingIsLeft(t *testing.T) {
	consumer := alertConsumer()
	built := buildWithPending(t, consumer, 3, eventstest.Options{})

	result, err := built.Service.Drain(t.Context(), "alert")

	require.NoError(t, err)
	require.Equal(t, service.DrainResult{Handled: 3}, result)
	for _, row := range built.Store.All("alert") {
		require.Equal(t, models.StatusDelivered, row.Status)
	}
	again, err := built.Service.Drain(t.Context(), "alert")
	require.NoError(t, err)
	require.Zero(t, again.Handled)
	require.Len(t, consumer.Batches(), 1)
}

func TestDrain_HandsTheConsumerEachEntryAsACloudEvent(t *testing.T) {
	consumer := alertConsumer()
	built := eventstest.Build(t, eventstest.Options{Consumers: []service.Consumer{consumer}})
	occurred := time.Date(2026, 8, 20, 17, 42, 31, 0, time.UTC)
	event := makeEvent()
	event.Time = occurred
	require.NoError(t, built.Service.Emit(t.Context(), []models.Input{event}))

	_, err := built.Service.Drain(t.Context(), "alert")

	require.NoError(t, err)
	got := consumer.Batches()[0][0]
	require.Equal(t, "1.0", got.SpecVersion)
	require.Equal(t, event.ID, got.ID)
	require.Equal(t, "urn:infisical:approval", got.Source)
	require.Equal(t, eventType, got.Type)
	require.Equal(t, occurred, got.Time)
	require.JSONEq(t, `{"targetIds":["t-1"]}`, string(got.Data))
	require.False(t, got.IsFinalAttempt)
}

func TestDrain_RetriesTheWholeBatchWhenTheConsumerFails(t *testing.T) {
	consumer := alertConsumer()
	consumer.HandleBatch = func(context.Context, []service.Event) ([]models.Result, error) {
		return nil, errors.New("smtp unreachable")
	}
	built := buildWithPending(t, consumer, 2, eventstest.Options{})

	_, err := built.Service.Drain(t.Context(), "alert")

	require.NoError(t, err)
	for _, row := range built.Store.All("alert") {
		require.Equal(t, models.StatusRetry, row.Status)
		require.Equal(t, 1, row.Attempts)
		require.Equal(t, "smtp unreachable", *row.LastError)
	}
}

func TestDrain_RetriesAnEntryTheConsumerReturnedNoResultFor(t *testing.T) {
	consumer := alertConsumer()
	consumer.HandleBatch = func(_ context.Context, events []service.Event) ([]models.Result, error) {
		return []models.Result{{EventID: events[0].ID, Status: models.ResultDelivered}}, nil
	}
	built := buildWithPending(t, consumer, 2, eventstest.Options{})

	_, err := built.Service.Drain(t.Context(), "alert")

	require.NoError(t, err)
	rows := built.Store.All("alert")
	require.Equal(t, models.StatusDelivered, rows[0].Status)
	require.Equal(t, models.StatusRetry, rows[1].Status)
	require.Equal(t, "Consumer returned no result for this event", *rows[1].LastError)
}

func TestDrain_DoesNotHandAnEntryOutAgainBeforeItsBackoffHasPassed(t *testing.T) {
	consumer := alertConsumer()
	consumer.HandleBatch = retryAll("later")
	built := buildWithPending(t, consumer, 1, eventstest.Options{})
	ctx := t.Context()

	_, err := built.Service.Drain(ctx, "alert")
	require.NoError(t, err)
	waiting, err := built.Service.Drain(ctx, "alert")
	require.NoError(t, err)
	require.Zero(t, waiting.Handled)
	require.Len(t, consumer.Batches(), 1)

	built.Store.ElapseBackoff()
	due, err := built.Service.Drain(ctx, "alert")
	require.NoError(t, err)
	require.Equal(t, 1, due.Handled)
	require.Equal(t, 2, built.Store.All("alert")[0].Attempts)
}

func TestDrain_TellsTheConsumerAboutItsLastAttemptAndFailsTheEntryAfterIt(t *testing.T) {
	consumer := alertConsumer()
	consumer.HandleBatch = retryAll("still down")
	built := buildWithPending(t, consumer, 1, eventstest.Options{})
	ctx := t.Context()

	for range models.MaxAttempts {
		_, err := built.Service.Drain(ctx, "alert")
		require.NoError(t, err)
		built.Store.ElapseBackoff()
	}

	batches := consumer.Batches()
	require.Len(t, batches, models.MaxAttempts)
	for i, batch := range batches {
		require.Equal(t, i == models.MaxAttempts-1, batch[0].IsFinalAttempt)
	}
	row := built.Store.All("alert")[0]
	require.Equal(t, models.StatusFailed, row.Status)
	require.Equal(t, models.MaxAttempts, row.Attempts)
	require.Equal(t, []eventstest.Exhausted{{Consumer: "alert", Count: 1}}, built.Metrics.Exhaustions)
	none, err := built.Service.Drain(ctx, "alert")
	require.NoError(t, err)
	require.Zero(t, none.Handled)
}

func TestDrain_ReportsAClaimTakenAwayMidDeliveryAndLeavesTheNewOwnersEntryAlone(t *testing.T) {
	logs := &logBuffer{}
	consumer := alertConsumer()
	var built *eventstest.Events
	newOwner := uuid.New()
	consumer.HandleBatch = func(_ context.Context, events []service.Event) ([]models.Result, error) {
		// The sweeper recycled the claim and another worker took the entry while this one was delivering.
		built.Store.Patch(built.Store.All("alert")[0].ID, func(row *eventstest.Row) { row.LockToken = &newOwner })
		return []models.Result{{EventID: events[0].ID, Status: models.ResultDelivered}}, nil
	}
	built = buildWithPending(t, consumer, 1, eventstest.Options{Logger: logs.logger()})

	_, err := built.Service.Drain(t.Context(), "alert")

	require.NoError(t, err)
	row := built.Store.All("alert")[0]
	require.Equal(t, models.StatusProcessing, row.Status)
	require.Equal(t, newOwner, *row.LockToken)
	require.Contains(t, logs.String(), "settled 0 of 1 row(s); the rest were no longer held by this claim [consumer=alert]")
}

func TestDrain_SaysNothingWhenEveryClaimedEntrySettles(t *testing.T) {
	logs := &logBuffer{}
	built := buildWithPending(t, alertConsumer(), 2, eventstest.Options{Logger: logs.logger()})

	_, err := built.Service.Drain(t.Context(), "alert")

	require.NoError(t, err)
	require.NotContains(t, logs.String(), "no longer held")
}

func TestDrain_LeavesEntriesUntouchedWhenNoConsumerIsRegisteredUnderTheName(t *testing.T) {
	built := buildWithPending(t, alertConsumer(), 1, eventstest.Options{})

	result, err := built.Service.Drain(t.Context(), "renamed")

	require.NoError(t, err)
	require.Equal(t, service.DrainResult{UnknownConsumer: true}, result)
	require.Equal(t, models.StatusPending, built.Store.All("alert")[0].Status)
}

func TestDrain_KeepsTheClaimFreshWhileTheConsumerIsStillHandling(t *testing.T) {
	consumer := alertConsumer()
	var built *eventstest.Events
	var lockedAtStart, lockedAtEnd time.Time
	consumer.HandleBatch = func(_ context.Context, events []service.Event) ([]models.Result, error) {
		lockedAtStart = *built.Store.All("alert")[0].LockedAt
		time.Sleep(80 * time.Millisecond)
		lockedAtEnd = *built.Store.All("alert")[0].LockedAt
		return []models.Result{{EventID: events[0].ID, Status: models.ResultDelivered}}, nil
	}
	built = buildWithPending(t, consumer, 1, eventstest.Options{Timing: service.Timing{ClaimHeartbeat: 10 * time.Millisecond}})

	_, err := built.Service.Drain(t.Context(), "alert")

	require.NoError(t, err)
	require.True(t, lockedAtEnd.After(lockedAtStart))
	require.Equal(t, models.StatusDelivered, built.Store.All("alert")[0].Status)
}

func TestDrain_GivesUpOnAConsumerThatNeverSettlesAndRetriesTheBatch(t *testing.T) {
	consumer := alertConsumer()
	consumer.HandleBatch = func(ctx context.Context, _ []service.Event) ([]models.Result, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	built := buildWithPending(t, consumer, 1, eventstest.Options{Timing: service.Timing{HandleTimeout: 30 * time.Millisecond}})

	_, err := built.Service.Drain(t.Context(), "alert")

	require.NoError(t, err)
	row := built.Store.All("alert")[0]
	require.Equal(t, models.StatusRetry, row.Status)
	require.Equal(t, "Consumer 'alert' did not finish handling the batch within 0s", *row.LastError)
}

func TestDrain_TriesAgainWhenSavingTheResultsFailsOnce(t *testing.T) {
	fake := eventstest.NewFakeStore()
	wrapped := &failingStore{Store: fake}
	consumer := alertConsumer()
	built := eventstest.Build(t, eventstest.Options{
		Consumers: []service.Consumer{consumer}, Store: wrapped, Timing: service.Timing{CommitRetryDelay: time.Millisecond},
	})
	require.NoError(t, built.Service.Emit(t.Context(), makeEvents(1)))
	wrapped.saveErrs.Store(1)

	_, err := built.Service.Drain(t.Context(), "alert")

	require.NoError(t, err)
	require.Equal(t, int32(2), wrapped.saveCalls.Load())
	require.Len(t, consumer.Batches(), 1, "the consumer is not asked to deliver again")
}

func TestDrain_StopsAfterThreeFailedSavesSoTheSweeperCanTakeOver(t *testing.T) {
	wrapped := &failingStore{Store: eventstest.NewFakeStore()}
	built := eventstest.Build(t, eventstest.Options{
		Consumers: []service.Consumer{alertConsumer()}, Store: wrapped, Timing: service.Timing{CommitRetryDelay: time.Millisecond},
	})
	require.NoError(t, built.Service.Emit(t.Context(), makeEvents(1)))
	wrapped.saveErrs.Store(10)

	_, err := built.Service.Drain(t.Context(), "alert")

	require.ErrorContains(t, err, "connection reset")
	require.Equal(t, int32(3), wrapped.saveCalls.Load())
}

// --- sweep ---

func claimAll(t *testing.T, built *eventstest.Events) []*models.Entry {
	t.Helper()
	claim, err := built.Store.ClaimBatch(t.Context(), "alert", 100)
	require.NoError(t, err)
	return claim.Entries()
}

func backdateLock(built *eventstest.Events, id int64, attempts int) {
	longAgo := time.Now().Add(-time.Hour)
	built.Store.Patch(id, func(row *eventstest.Row) { row.LockedAt, row.Attempts = &longAgo, attempts })
}

func TestSweepStaleClaims_BacksOffAStaleClaimFailsAnExhaustedOneAndLeavesALiveOneAlone(t *testing.T) {
	built := buildWithPending(t, alertConsumer(), 3, eventstest.Options{})
	entries := claimAll(t, built)
	backdateLock(built, entries[1].ID(), 0)
	backdateLock(built, entries[2].ID(), models.MaxAttempts-1)

	require.NoError(t, built.Service.SweepStaleClaims(t.Context()))

	rows := built.Store.All("alert")
	require.Equal(t, models.StatusProcessing, rows[0].Status)
	require.Equal(t, models.StatusRetry, rows[1].Status)
	require.Equal(t, 1, rows[1].Attempts)
	require.Equal(t, models.StatusFailed, rows[2].Status)
	require.Equal(t, []eventstest.Exhausted{{Consumer: "alert", Count: 1}}, built.Metrics.Exhaustions)
}

func TestSweepStaleClaims_RecordsNothingWhenNoClaimIsStale(t *testing.T) {
	logs := &logBuffer{}
	built := buildWithPending(t, alertConsumer(), 1, eventstest.Options{Logger: logs.logger()})
	claimAll(t, built)

	require.NoError(t, built.Service.SweepStaleClaims(t.Context()))

	require.Empty(t, built.Metrics.Exhaustions)
	require.NotContains(t, logs.String(), "recovered stale claims")
}

type staleScript struct {
	store.Store
	sizes  []int
	limits []int
}

func (s *staleScript) LockStaleClaims(_ context.Context, _ time.Duration, limit int) ([]*models.Entry, error) {
	s.limits = append(s.limits, limit)
	size := limit
	if len(s.limits) <= len(s.sizes) {
		size = s.sizes[len(s.limits)-1]
	}
	entries := make([]*models.Entry, size)
	for i := range entries {
		entries[i] = models.RestoreEntry(models.EntryRecord{
			ID: int64(i), Consumer: "alert", EventID: uuid.New(), EventType: eventType, Status: models.StatusProcessing,
		})
	}
	return entries, nil
}

func TestSweepStaleClaims_KeepsSweepingWhileBatchesComeBackFullAndStopsAtABound(t *testing.T) {
	script := &staleScript{Store: eventstest.NewFakeStore()}
	built := eventstest.Build(t, eventstest.Options{Store: script})

	require.NoError(t, built.Service.SweepStaleClaims(t.Context()))

	require.Len(t, script.limits, 10)
	for _, limit := range script.limits {
		require.Equal(t, 1000, limit)
	}
}

func TestSweepStaleClaims_StopsAfterTheFirstBatchThatComesBackShort(t *testing.T) {
	script := &staleScript{Store: eventstest.NewFakeStore(), sizes: []int{1000, 999, 1000}}
	built := eventstest.Build(t, eventstest.Options{Store: script})

	require.NoError(t, built.Service.SweepStaleClaims(t.Context()))

	require.Len(t, script.limits, 2)
}

// --- prune ---

func TestPruneTerminalRows_DeletesDeliveredOlderThanADayAndFailedOlderThanThirty(t *testing.T) {
	built := buildWithPending(t, alertConsumer(), 5, eventstest.Options{})
	rows := built.Store.All("alert")
	set := func(id int64, status models.Status, age time.Duration) {
		built.Store.Patch(id, func(row *eventstest.Row) { row.Status, row.UpdatedAt = status, time.Now().Add(-age) })
	}
	set(rows[0].ID, models.StatusDelivered, 25*time.Hour)
	set(rows[1].ID, models.StatusDelivered, 23*time.Hour)
	set(rows[2].ID, models.StatusFailed, 31*24*time.Hour)
	set(rows[3].ID, models.StatusFailed, 29*24*time.Hour)
	set(rows[4].ID, models.StatusPending, 90*24*time.Hour)

	require.NoError(t, built.Service.PruneTerminalRows(t.Context()))

	var remaining []int64
	for _, row := range built.Store.All("alert") {
		remaining = append(remaining, row.ID)
	}
	require.Equal(t, []int64{rows[1].ID, rows[3].ID, rows[4].ID}, remaining)
}

// --- relay ---

func TestRelayDueEvents_EnqueuesOneFlushJobPerConsumerWithDueWork(t *testing.T) {
	audit := &eventstest.FakeConsumer{ConsumerName: "audit", Subscribes: func(string) bool { return false }}
	built := eventstest.Build(t, eventstest.Options{Consumers: []service.Consumer{alertConsumer(), audit}})
	require.NoError(t, built.Service.Emit(t.Context(), makeEvents(3)))

	require.NoError(t, built.Service.RelayDueEvents(t.Context()))
	require.NoError(t, built.Service.RelayDueEvents(t.Context()))

	jobs := built.Queue.Jobs()
	require.Len(t, jobs, 1, "a repeat enqueue for the same consumer is deduped by job id")
	require.Equal(t, queue.QueueEventOutboxFlush, jobs[0].Queue)
	require.Equal(t, queue.JobEventOutboxFlush, jobs[0].Name)
	require.JSONEq(t, `{"consumer":"alert"}`, string(jobs[0].Payload))
	require.Equal(t, queue.JobOptions{JobID: "outbox-flush-alert", Attempts: 1}, jobs[0].Options)
	require.Empty(t, built.Metrics.OldestPending, "telemetry is off")
}

func TestRelayDueEvents_EnqueuesNothingWhenNoWorkIsDue(t *testing.T) {
	built := eventstest.Build(t, eventstest.Options{Consumers: []service.Consumer{alertConsumer()}})
	require.NoError(t, built.Service.RelayDueEvents(t.Context()))
	require.Empty(t, built.Queue.Jobs())
}

func TestRelayDueEvents_ReportsTheOldestUndeliveredEventWhenTelemetryIsOn(t *testing.T) {
	built := buildWithPending(t, alertConsumer(), 1, eventstest.Options{})
	built.Metrics.On = true

	require.NoError(t, built.Service.RelayDueEvents(t.Context()))

	require.Len(t, built.Metrics.OldestPending, 1)
	require.Equal(t, "alert", built.Metrics.OldestPending[0][0].Consumer)
}

// --- start / stop ---

func TestStart_RegistersCronsStartsTheFlushWorkerAndRelaysOnAPrimaryGeneralWorker(t *testing.T) {
	consumer := alertConsumer()
	built := buildWithPending(t, consumer, 1, eventstest.Options{
		Timing: service.Timing{RelayInterval: 10 * time.Millisecond, RelayStartJitter: time.Millisecond},
	})

	require.NoError(t, built.Service.Start())
	t.Cleanup(built.Service.Stop)

	jobs := built.Cron.Jobs()
	require.Len(t, jobs, 2)
	require.Equal(t, "event-outbox-stale-claim-sweeper", jobs[0].Name)
	require.Equal(t, "*/5 * * * *", jobs[0].Pattern)
	require.Equal(t, "event-outbox-cleanup", jobs[1].Name)
	require.Equal(t, "*/15 * * * *", jobs[1].Pattern)
	for _, job := range jobs {
		require.False(t, job.Disabled)
		require.Equal(t, time.Hour, job.RunHashTTL)
	}

	require.Eventually(t, func() bool { return len(built.Queue.Jobs()) == 1 }, 2*time.Second, 5*time.Millisecond)
	require.NoError(t, built.Queue.Drain(t.Context()))
	require.Equal(t, models.StatusDelivered, built.Store.All("alert")[0].Status)
}

func TestStart_DisablesCronsAndNeverRelaysOnASecondaryInstance(t *testing.T) {
	built := buildWithPending(t, alertConsumer(), 1, eventstest.Options{
		IsSecondaryInstance: true, Timing: service.Timing{RelayInterval: 5 * time.Millisecond, RelayStartJitter: time.Millisecond},
	})

	require.NoError(t, built.Service.Start())
	t.Cleanup(built.Service.Stop)

	for _, job := range built.Cron.Jobs() {
		require.True(t, job.Disabled)
	}
	time.Sleep(50 * time.Millisecond)
	require.Empty(t, built.Queue.Jobs())
}

func TestStart_DoesNotRelayOutsideTheGeneralWorkerRunMode(t *testing.T) {
	built := buildWithPending(t, alertConsumer(), 1, eventstest.Options{
		APIOnly: true, Timing: service.Timing{RelayInterval: 5 * time.Millisecond, RelayStartJitter: time.Millisecond},
	})

	require.NoError(t, built.Service.Start())
	t.Cleanup(built.Service.Stop)

	time.Sleep(50 * time.Millisecond)
	require.Empty(t, built.Queue.Jobs())
	for _, job := range built.Cron.Jobs() {
		require.False(t, job.Disabled, "the cron manager itself skips registrations on api-only instances")
	}
}

func TestStop_EndsTheRelayAndIsSafeWhenNothingWasStarted(t *testing.T) {
	never := eventstest.Build(t, eventstest.Options{})
	never.Service.Stop()

	built := eventstest.Build(t, eventstest.Options{
		Consumers: []service.Consumer{alertConsumer()},
		Timing:    service.Timing{RelayInterval: 5 * time.Millisecond, RelayStartJitter: time.Millisecond},
	})
	require.NoError(t, built.Service.Start())
	built.Service.Stop()
	built.Service.Stop()

	require.NoError(t, built.Service.Emit(t.Context(), makeEvents(1)))
	time.Sleep(50 * time.Millisecond)
	require.Empty(t, built.Queue.Jobs())
}

func TestFlushWorker_LogsAndReturnsTheErrorWhenAFlushCrashes(t *testing.T) {
	logs := &logBuffer{}
	wrapped := &failingStore{Store: eventstest.NewFakeStore()}
	built := eventstest.Build(t, eventstest.Options{
		Consumers: []service.Consumer{alertConsumer()}, Store: wrapped, Logger: logs.logger(),
		APIOnly: true, Timing: service.Timing{CommitRetryDelay: time.Millisecond},
	})
	require.NoError(t, built.Service.Emit(t.Context(), makeEvents(1)))
	require.NoError(t, built.Service.Start())
	wrapped.saveErrs.Store(10)
	require.NoError(t, built.Queue.Enqueue(t.Context(), queue.QueueEventOutboxFlush, queue.JobEventOutboxFlush,
		map[string]string{"consumer": "alert"}, queue.JobOptions{}))

	err := built.Queue.Drain(t.Context())

	require.ErrorContains(t, err, "connection reset")
	require.Contains(t, logs.String(), "event-outbox: flush worker crashed [consumer=alert]")
}

// --- consumer helpers ---

func TestRunSerially_AFailureCostsOnlyThatEventARetry(t *testing.T) {
	events := []service.Event{{ID: uuid.New()}, {ID: uuid.New()}, {ID: uuid.New()}}
	var order []uuid.UUID

	results := service.RunSerially(t.Context(), events, func(_ context.Context, event service.Event) (models.Result, error) {
		order = append(order, event.ID)
		if event.ID == events[1].ID {
			return models.Result{}, errors.New("slack 502")
		}
		return models.Result{EventID: event.ID, Status: models.ResultDelivered}, nil
	})

	require.Equal(t, []uuid.UUID{events[0].ID, events[1].ID, events[2].ID}, order)
	require.Equal(t, []models.Result{
		{EventID: events[0].ID, Status: models.ResultDelivered},
		{EventID: events[1].ID, Status: models.ResultRetry, Error: "slack 502"},
		{EventID: events[2].ID, Status: models.ResultDelivered},
	}, results)
}

func TestRunConcurrentlyByKey_SerialWithinAKeyAndBoundedAcrossKeys(t *testing.T) {
	type payload struct {
		Org string `json:"org"`
	}
	var events []service.Event
	for _, org := range []string{"a", "b", "a", "c", "b", ""} {
		data, _ := json.Marshal(payload{Org: org})
		events = append(events, service.Event{ID: uuid.New(), Data: data})
	}
	var mu sync.Mutex
	perOrg := map[string]int{}
	var running, peak atomic.Int32
	overlap := false

	results := service.RunConcurrentlyByKey(t.Context(), events, 2,
		func(event service.Event) string {
			var p payload
			_ = json.Unmarshal(event.Data, &p)
			return p.Org
		},
		func(_ context.Context, event service.Event) (models.Result, error) {
			var p payload
			_ = json.Unmarshal(event.Data, &p)
			now := running.Add(1)
			for {
				seen := peak.Load()
				if now <= seen || peak.CompareAndSwap(seen, now) {
					break
				}
			}
			mu.Lock()
			perOrg[p.Org]++
			if p.Org != "" && perOrg[p.Org] > 1 {
				overlap = true
			}
			mu.Unlock()
			time.Sleep(10 * time.Millisecond)
			mu.Lock()
			perOrg[p.Org]--
			mu.Unlock()
			running.Add(-1)
			return models.Result{EventID: event.ID, Status: models.ResultDelivered}, nil
		})

	require.Len(t, results, len(events))
	require.False(t, overlap, "events sharing a key never run at once")
	require.LessOrEqual(t, peak.Load(), int32(2))
}

func TestDecodePayload_FailsAnUnreadablePayloadForGood(t *testing.T) {
	var target struct {
		Count int `json:"count"`
	}
	event := service.Event{ID: uuid.New(), Data: json.RawMessage(`{"count":"three"}`)}

	failure := service.DecodePayload(event, &target, "reminder")

	require.NotNil(t, failure)
	require.Equal(t, event.ID, failure.EventID)
	require.Equal(t, models.ResultFailed, failure.Status)
	require.Contains(t, failure.Error, "Unreadable reminder payload:")

	event.Data = json.RawMessage(`{"count":3}`)
	require.Nil(t, service.DecodePayload(event, &target, "reminder"))
	require.Equal(t, 3, target.Count)
}
