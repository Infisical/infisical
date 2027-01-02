package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/clients"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/service"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	auditlogstreamtest "github.com/infisical/api/internal/domain/platform/auditlogstream/testing"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// The cases here were written from stream-delivery/service.ts, not ported from its service.test.ts.

type fakeSender struct {
	mu      sync.Mutex
	limit   clients.BatchLimit
	batches [][]clients.Event
	singles []clients.Event
	err     error
}

func (f *fakeSender) BatchLimit() clients.BatchLimit { return f.limit }

func (f *fakeSender) SendBatch(_ context.Context, _ json.RawMessage, events []clients.Event) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return f.err
	}
	f.batches = append(f.batches, events)
	return nil
}

type fakeSingleSender struct{ fakeSender }

func (f *fakeSingleSender) SendOne(_ context.Context, _ json.RawMessage, event clients.Event) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return f.err
	}
	f.singles = append(f.singles, event)
	return nil
}

type deliveryCipher struct{ err error }

func (deliveryCipher) Encrypt(_ context.Context, _ uuid.UUID, credentials json.RawMessage) ([]byte, error) {
	return credentials, nil
}

func (f deliveryCipher) Decrypt(_ context.Context, _ uuid.UUID, sealed []byte) (json.RawMessage, error) {
	return sealed, f.err
}

// fakeActivity treats eventType "activity" as session activity and sends it only to streams that
// opted in, marked so a test can tell it was prepared.
type fakeActivity struct{}

func (fakeActivity) IsActivityEvent(payload json.RawMessage) bool {
	return strings.Contains(string(payload), `"eventType":"activity"`)
}

func (fakeActivity) PrepareForDelivery(payload json.RawMessage, option *models.SessionActivityOption) (json.RawMessage, bool) {
	if option == nil {
		return nil, false
	}
	return json.RawMessage(strings.Replace(string(payload), `"activity"`, `"activity-prepared"`, 1)), true
}

type fakeAlerts struct {
	alerts []service.DeliveryFailed
	err    error
}

func (f *fakeAlerts) EmitDeliveryFailed(_ context.Context, _ *pgtx.Tx, alert *service.DeliveryFailed) error {
	if f.err != nil {
		return f.err
	}
	f.alerts = append(f.alerts, *alert)
	return nil
}

type deliveryEnv struct {
	delivery *service.Delivery
	streams  *auditlogstreamtest.FakeStore
	outbox   *auditlogstreamtest.FakeDeliveryStore
	datadog  *fakeSender
	custom   *fakeSingleSender
	alerts   *fakeAlerts
	queue    *fakeFlushEnqueuer
	cipher   *deliveryCipher
}

func newDeliveryEnv() *deliveryEnv {
	streams := auditlogstreamtest.NewFakeStore()
	env := &deliveryEnv{
		streams: streams, outbox: auditlogstreamtest.NewFakeDeliveryStore(streams),
		datadog: &fakeSender{limit: clients.BatchLimit{MaxLogs: 2, MaxBytes: 1 << 20}},
		custom:  &fakeSingleSender{fakeSender{limit: clients.BatchLimit{MaxLogs: 2, MaxBytes: 1 << 20}}},
		alerts:  &fakeAlerts{}, queue: &fakeFlushEnqueuer{}, cipher: &deliveryCipher{},
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	stores := service.DeliveryStores{Streams: streams, Outbox: env.outbox}
	snapshot := func() func() {
		restoreStreams, restoreOutbox := streams.Snapshot(), env.outbox.Snapshot()
		return func() { restoreStreams(); restoreOutbox() }
	}
	env.delivery = service.NewDelivery(logger, &service.DeliveryDeps{
		Streams: streams, Outbox: env.outbox, Tx: pgtx.NewInMemoryRunner(stores, snapshot),
		Senders: map[models.Provider]service.Sender{models.ProviderDatadog: env.datadog, models.ProviderCustom: env.custom},
		Cipher:  env.cipher, Activity: fakeActivity{}, Alerts: env.alerts,
		Flush: service.NewFlushQueue(logger, &fakeDebounce{claimed: map[uuid.UUID]bool{}}, env.queue),
	})
	return env
}

func (e *deliveryEnv) stream(t *testing.T, provider models.Provider, mode models.Mode, filters string) service.FlushJob {
	t.Helper()
	restored, err := models.RestoreFilters(json.RawMessage(filters))
	require.NoError(t, err)
	// Restored rather than new, since only a legacy stream is in single mode.
	legacy, err := models.RestoreStream(&models.Record{
		ID: uuid.New(), OrgID: uuid.New(), Provider: string(provider), EncryptedCredentials: []byte(`{"token":"t"}`),
		Mode: string(mode), Filters: restored.JSON(), CreatedAt: time.Now(), UpdatedAt: time.Now(),
	})
	require.NoError(t, err)
	stream, err := e.streams.Insert(context.Background(), legacy)
	require.NoError(t, err)
	return service.FlushJob{StreamID: stream.ID(), OrgID: stream.OrgID(), Provider: string(provider)}
}

func (e *deliveryEnv) queueEvents(t *testing.T, job service.FlushJob, eventTypes ...string) {
	t.Helper()
	deliveries := make([]store.NewDelivery, 0, len(eventTypes))
	for _, eventType := range eventTypes {
		id := uuid.New()
		deliveries = append(deliveries, store.NewDelivery{
			StreamID: job.StreamID, OrgID: job.OrgID, EventID: id, Payload: json.RawMessage(`{"id":"` + id.String() + `","eventType":"` + eventType + `"}`),
		})
	}
	require.NoError(t, e.outbox.InsertMany(context.Background(), deliveries))
}

func (e *deliveryEnv) statuses(job service.FlushJob) []models.DeliveryStatus {
	var out []models.DeliveryStatus
	rows := e.outbox.Rows(job.StreamID)
	for i := range rows {
		out = append(out, rows[i].Status)
	}
	return out
}

func (e *deliveryEnv) storedStream(t *testing.T, job service.FlushJob) *models.Stream {
	t.Helper()
	stream, err := e.streams.FindByID(context.Background(), job.StreamID, pgtx.Primary)
	require.NoError(t, err)
	return stream
}

func TestDelivery_FlushSendsDueEventsInBatchesWithinTheProvidersLimit(t *testing.T) {
	env := newDeliveryEnv()
	job := env.stream(t, models.ProviderDatadog, models.ModeBatch, `null`)
	env.queueEvents(t, job, "a", "b", "c")

	require.NoError(t, env.delivery.RunFlushJob(context.Background(), job))

	require.Len(t, env.datadog.batches, 2)
	require.Len(t, env.datadog.batches[0], 2)
	require.Len(t, env.datadog.batches[1], 1)
	require.Equal(t, []models.DeliveryStatus{models.DeliveryDelivered, models.DeliveryDelivered, models.DeliveryDelivered}, env.statuses(job))
	require.Nil(t, env.storedStream(t, job).FailingSince())
}

func TestDelivery_FlushSendsASingleModeStreamOneEventPerRequest(t *testing.T) {
	env := newDeliveryEnv()
	job := env.stream(t, models.ProviderCustom, models.ModeSingle, `null`)
	env.queueEvents(t, job, "a", "b", "c", "d", "e", "f", "g")

	require.NoError(t, env.delivery.RunFlushJob(context.Background(), job))

	require.Len(t, env.custom.singles, 7)
	require.Empty(t, env.custom.batches)
}

func TestDelivery_ASingleModeStreamOfAProviderWithoutSingleSendsFailsItsAttempt(t *testing.T) {
	env := newDeliveryEnv()
	job := env.stream(t, models.ProviderDatadog, models.ModeSingle, `null`)
	env.queueEvents(t, job, "a")

	require.NoError(t, env.delivery.RunFlushJob(context.Background(), job))

	require.Equal(t, []models.DeliveryStatus{models.DeliveryRetry}, env.statuses(job))
	require.Empty(t, env.datadog.batches)
}

func TestDelivery_AFailedSendRetriesWithBackoffAndLeavesTheStreamHealthy(t *testing.T) {
	env := newDeliveryEnv()
	job := env.stream(t, models.ProviderDatadog, models.ModeBatch, `null`)
	env.queueEvents(t, job, "a")
	env.datadog.err = errors.New("Request failed with status code 503")

	require.NoError(t, env.delivery.RunFlushJob(context.Background(), job))

	rows := env.outbox.Rows(job.StreamID)
	require.Equal(t, models.DeliveryRetry, rows[0].Status)
	require.Equal(t, 1, rows[0].Attempts)
	require.True(t, rows[0].NextRetryAt.After(time.Now().Add(20*time.Second)))
	require.Nil(t, env.storedStream(t, job).FailingSince())
	require.Empty(t, env.alerts.alerts)
}

func TestDelivery_TheFinalFailedAttemptDropsTheEventFlagsTheStreamAndAlertsOnce(t *testing.T) {
	env := newDeliveryEnv()
	job := env.stream(t, models.ProviderDatadog, models.ModeBatch, `null`)
	env.datadog.err = errors.New(strings.Repeat("x", 600))
	lastAttempt := models.MaxDeliveryAttempts - 1
	for range 2 {
		env.queueEvents(t, job, "a")
		rows := env.outbox.Rows(job.StreamID)
		env.outbox.Patch(rows[len(rows)-1].ID, auditlogstreamtest.DeliveryPatch{Attempts: &lastAttempt})
		require.NoError(t, env.delivery.RunFlushJob(context.Background(), job))
		require.Empty(t, env.outbox.Rows(job.StreamID), "a dropped event is deleted")
	}

	stream := env.storedStream(t, job)
	require.NotNil(t, stream.FailingSince())
	require.Equal(t, strings.Repeat("x", 500), *stream.LastDeliveryError())
	require.Len(t, env.alerts.alerts, 1, "a stream that stays down alerts once")
	alert := env.alerts.alerts[0]
	require.Equal(t, service.DeliveryFailed{
		OrgID: job.OrgID, StreamID: job.StreamID, Provider: "datadog", ErrorMessage: strings.Repeat("x", 500),
		DroppedCount: 1, FailingSince: *stream.FailingSince(),
	}, alert)

	env.datadog.err = nil
	env.queueEvents(t, job, "a")
	require.NoError(t, env.delivery.RunFlushJob(context.Background(), job))
	require.Nil(t, env.storedStream(t, job).FailingSince(), "a clean batch clears the failing flag")
}

func TestDelivery_AFailedAlertKeepsTheEventClaimedRatherThanDroppingItUnannounced(t *testing.T) {
	env := newDeliveryEnv()
	job := env.stream(t, models.ProviderDatadog, models.ModeBatch, `null`)
	env.queueEvents(t, job, "a")
	lastAttempt := models.MaxDeliveryAttempts - 1
	env.outbox.Patch(env.outbox.Rows(job.StreamID)[0].ID, auditlogstreamtest.DeliveryPatch{Attempts: &lastAttempt})
	env.datadog.err = errors.New("down")
	env.alerts.err = errors.New("event outbox unavailable")

	require.Error(t, env.delivery.RunFlushJob(context.Background(), job))

	require.Equal(t, []models.DeliveryStatus{models.DeliveryProcessing}, env.statuses(job))
	require.Nil(t, env.storedStream(t, job).FailingSince())
}

func TestDelivery_UndecryptableCredentialsFailTheAttemptWithAMessageForTheCustomer(t *testing.T) {
	env := newDeliveryEnv()
	job := env.stream(t, models.ProviderDatadog, models.ModeBatch, `null`)
	env.queueEvents(t, job, "a")
	lastAttempt := models.MaxDeliveryAttempts - 1
	env.outbox.Patch(env.outbox.Rows(job.StreamID)[0].ID, auditlogstreamtest.DeliveryPatch{Attempts: &lastAttempt})
	env.cipher.err = errors.New("kms: key disabled")

	require.NoError(t, env.delivery.RunFlushJob(context.Background(), job))

	require.Empty(t, env.datadog.batches)
	require.Equal(t,
		"Could not decrypt this stream's credentials. Check that the organization's KMS key is available, then update the stream's credentials.",
		*env.storedStream(t, job).LastDeliveryError())
}

func TestDelivery_SessionActivityFollowsTheStreamsCurrentOption(t *testing.T) {
	env := newDeliveryEnv()
	optedOut := env.stream(t, models.ProviderDatadog, models.ModeBatch, `null`)
	env.queueEvents(t, optedOut, "activity", "a")
	require.NoError(t, env.delivery.RunFlushJob(context.Background(), optedOut))
	require.Len(t, env.datadog.batches, 1)
	require.Equal(t, "a", env.datadog.batches[0][0]["eventType"])
	require.Equal(t, []models.DeliveryStatus{models.DeliveryDelivered, models.DeliveryDelivered}, env.statuses(optedOut), "a withheld event counts as delivered")

	optedIn := env.stream(t, models.ProviderDatadog, models.ModeBatch, `{"pamSessionActivity":{"includeOutput":false}}`)
	env.queueEvents(t, optedIn, "activity")
	require.NoError(t, env.delivery.RunFlushJob(context.Background(), optedIn))
	require.Equal(t, "activity-prepared", env.datadog.batches[1][0]["eventType"])
	require.Contains(t, string(env.outbox.Rows(optedIn.StreamID)[0].Payload), `"eventType":"activity"}`, "the stored payload is untouched")
}

func TestDelivery_FlushIgnoresADeletedStreamAndAnUnknownProvider(t *testing.T) {
	env := newDeliveryEnv()
	job := env.stream(t, models.ProviderDatadog, models.ModeBatch, `null`)
	env.queueEvents(t, job, "a")

	unknown := job
	unknown.Provider = "carrier-pigeon"
	require.NoError(t, env.delivery.RunFlushJob(context.Background(), unknown))
	require.Equal(t, []models.DeliveryStatus{models.DeliveryPending}, env.statuses(job))

	_, err := env.streams.DeleteByID(context.Background(), job.StreamID)
	require.NoError(t, err)
	require.NoError(t, env.delivery.RunFlushJob(context.Background(), job))
	require.Equal(t, []models.DeliveryStatus{models.DeliveryPending}, env.statuses(job))
	require.Empty(t, env.datadog.batches)
}

func TestDelivery_SweepHandsBackStaleClaimsDropsSpentOnesAndWakesOverdueStreams(t *testing.T) {
	env := newDeliveryEnv()
	ctx := context.Background()
	job := env.stream(t, models.ProviderDatadog, models.ModeBatch, `null`)
	env.queueEvents(t, job, "a", "b", "c")
	rows := env.outbox.Rows(job.StreamID)
	lastAttempt := models.MaxDeliveryAttempts - 1
	env.outbox.Patch(rows[1].ID, auditlogstreamtest.DeliveryPatch{Attempts: &lastAttempt})
	_, err := env.outbox.ClaimBatch(ctx, job.StreamID, 10)
	require.NoError(t, err)
	longAgo := time.Now().Add(-time.Hour)
	env.outbox.Patch(rows[0].ID, auditlogstreamtest.DeliveryPatch{LockedAt: &longAgo})
	env.outbox.Patch(rows[1].ID, auditlogstreamtest.DeliveryPatch{LockedAt: &longAgo})

	require.NoError(t, env.delivery.SweepStaleClaims(ctx))

	after := env.outbox.Rows(job.StreamID)
	require.Len(t, after, 2, "the claim out of attempts is dropped")
	require.Equal(t, models.DeliveryRetry, after[0].Status)
	require.Equal(t, 1, after[0].Attempts)
	require.Equal(t, models.DeliveryProcessing, after[1].Status, "a fresh claim is left to its worker")
	require.Len(t, env.alerts.alerts, 1)
	require.Equal(t, "The delivery worker stopped during the final delivery attempt.", env.alerts.alerts[0].ErrorMessage)
	require.Equal(t, "datadog", env.alerts.alerts[0].Provider)
	require.Equal(t, []service.FlushJob{job}, env.queue.jobs, "the stream with a retry due is woken")
}

func TestDelivery_CleanupPrunesOldDeliveredRowsAndRowsOfDeletedStreams(t *testing.T) {
	env := newDeliveryEnv()
	ctx := context.Background()
	live, gone := env.stream(t, models.ProviderDatadog, models.ModeBatch, `null`), env.stream(t, models.ProviderDatadog, models.ModeBatch, `null`)
	env.queueEvents(t, live, "a", "b", "c")
	env.queueEvents(t, gone, "a")
	rows := env.outbox.Rows(live.StreamID)
	delivered, hourAgo := models.DeliveryDelivered, time.Now().Add(-time.Hour)
	env.outbox.Patch(rows[0].ID, auditlogstreamtest.DeliveryPatch{Status: &delivered, UpdatedAt: &hourAgo})
	env.outbox.Patch(rows[1].ID, auditlogstreamtest.DeliveryPatch{Status: &delivered})
	_, err := env.streams.DeleteByID(ctx, gone.StreamID)
	require.NoError(t, err)

	env.delivery.RunCleanup(ctx)

	require.Equal(t, []models.DeliveryStatus{models.DeliveryDelivered, models.DeliveryPending}, env.statuses(live))
	require.Empty(t, env.outbox.Rows(gone.StreamID))
}
