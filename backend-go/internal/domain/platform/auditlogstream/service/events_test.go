package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	auditlogmodels "github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/service"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	auditlogstreamtest "github.com/infisical/api/internal/domain/platform/auditlogstream/testing"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// The cases here were written from stream-events/service.ts, not ported from its service.test.ts.

type fakeDebounce struct {
	claimed map[uuid.UUID]bool
	err     error
}

func (f *fakeDebounce) Claim(_ context.Context, streamID uuid.UUID, _ time.Duration) (bool, error) {
	if f.err != nil {
		return false, f.err
	}
	if f.claimed[streamID] {
		return false, nil
	}
	f.claimed[streamID] = true
	return true, nil
}

type fakeFlushEnqueuer struct {
	jobs   []service.FlushJob
	delays []time.Duration
	err    error
}

func (f *fakeFlushEnqueuer) EnqueueFlush(_ context.Context, job service.FlushJob, delay time.Duration) error {
	if f.err != nil {
		return f.err
	}
	f.jobs, f.delays = append(f.jobs, job), append(f.delays, delay)
	return nil
}

type fakeProjectTypes struct {
	types map[string]string
	calls int
}

func (f *fakeProjectTypes) ProjectTypesByID(context.Context, []string) (map[string]string, error) {
	f.calls++
	return f.types, nil
}

type eventsEnv struct {
	events   *service.Events
	streams  *auditlogstreamtest.FakeStore
	outbox   *auditlogstreamtest.FakeDeliveryStore
	queue    *fakeFlushEnqueuer
	debounce *fakeDebounce
	projects *fakeProjectTypes
}

func newEventsEnv() *eventsEnv {
	streams := auditlogstreamtest.NewFakeStore()
	env := &eventsEnv{
		streams: streams, outbox: auditlogstreamtest.NewFakeDeliveryStore(streams),
		queue: &fakeFlushEnqueuer{}, debounce: &fakeDebounce{claimed: map[uuid.UUID]bool{}}, projects: &fakeProjectTypes{types: map[string]string{}},
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	env.events = service.NewEvents(&service.EventsDeps{
		Streams: streams, Tx: pgtx.NewInMemoryRunner[store.DeliveryStore](env.outbox, env.outbox.Snapshot),
		Projects: env.projects, Flush: service.NewFlushQueue(logger, env.debounce, env.queue),
	})
	return env
}

func (e *eventsEnv) stream(t *testing.T, orgID uuid.UUID, filters string) *models.Stream {
	t.Helper()
	restored, err := models.RestoreFilters(json.RawMessage(filters))
	require.NoError(t, err)
	stream, err := e.streams.Insert(context.Background(), models.NewStream(&models.NewStreamInput{
		OrgID: orgID, Provider: models.ProviderDatadog, EncryptedCredentials: []byte("sealed"), Filters: restored, Now: time.Now(),
	}))
	require.NoError(t, err)
	return stream
}

func auditLog(orgID uuid.UUID, projectID string) *auditlogmodels.Log {
	at := time.Date(2026, 11, 19, 10, 0, 0, 0, time.UTC)
	return &auditlogmodels.Log{
		ID: uuid.NewString(), OrgID: orgID.String(), ProjectID: projectID, Actor: "user", ActorMetadata: map[string]any{"userId": "u1"},
		EventType: "get-secrets", EventMetadata: map[string]any{"path": "/"}, CreatedAt: at, UpdatedAt: at, ExpiresAt: at.Add(time.Hour),
	}
}

func TestEvents_Deliver_QueuesEachLogForTheOrgsStreamsAndWakesThemOnce(t *testing.T) {
	env := newEventsEnv()
	orgID, otherOrg := uuid.New(), uuid.New()
	first, second := env.stream(t, orgID, `null`), env.stream(t, orgID, `{}`)
	unrelated := env.stream(t, otherOrg, `null`)
	logs := []*auditlogmodels.Log{auditLog(orgID, ""), auditLog(orgID, "")}

	require.NoError(t, env.events.Deliver(context.Background(), logs))

	for _, stream := range []*models.Stream{first, second} {
		rows := env.outbox.Rows(stream.ID())
		require.Len(t, rows, 2)
		require.Equal(t, logs[0].ID, rows[0].EventID.String())
		require.JSONEq(t, `{"id":"`+logs[0].ID+`","actor":"user","actorMetadata":{"userId":"u1"},"ipAddress":null,"eventType":"get-secrets",
			"eventMetadata":{"path":"/"},"userAgent":null,"userAgentType":null,"projectId":null,"orgId":"`+orgID.String()+`",
			"createdAt":"2026-11-19T10:00:00.000Z","updatedAt":"2026-11-19T10:00:00.000Z","expiresAt":"2026-11-19T11:00:00.000Z"}`, string(rows[0].Payload))
	}
	require.Empty(t, env.outbox.Rows(unrelated.ID()))
	require.ElementsMatch(t, []service.FlushJob{
		{StreamID: first.ID(), OrgID: orgID, Provider: "datadog"}, {StreamID: second.ID(), OrgID: orgID, Provider: "datadog"},
	}, env.queue.jobs)
	require.Equal(t, models.FlushDebounce, env.queue.delays[0])
	require.Zero(t, env.projects.calls, "no stream filters by product")

	// The same batch again, as after an untrimmed buffer: nothing new is stored, and the debounce covers the wake.
	require.NoError(t, env.events.Deliver(context.Background(), logs))
	require.Len(t, env.outbox.Rows(first.ID()), 2)
	require.Len(t, env.queue.jobs, 2)
}

func TestEvents_Deliver_AppliesProductFilters(t *testing.T) {
	env := newEventsEnv()
	orgID := uuid.New()
	pamOnly := env.stream(t, orgID, `{"products":["pam"]}`)
	orgOnly := env.stream(t, orgID, `{"products":["organization"]}`)
	everything := env.stream(t, orgID, `null`)
	env.projects.types = map[string]string{"pam-project": "pam"}
	pamLog, orgLog, unknownLog := auditLog(orgID, "pam-project"), auditLog(orgID, ""), auditLog(orgID, "deleted-project")

	require.NoError(t, env.events.Deliver(context.Background(), []*auditlogmodels.Log{pamLog, orgLog, unknownLog}))

	eventIDs := func(stream *models.Stream) []string {
		var ids []string
		for _, row := range env.outbox.Rows(stream.ID()) {
			ids = append(ids, row.EventID.String())
		}
		return ids
	}
	require.Equal(t, []string{pamLog.ID}, eventIDs(pamOnly))
	require.Equal(t, []string{orgLog.ID}, eventIDs(orgOnly))
	require.Equal(t, []string{pamLog.ID, orgLog.ID, unknownLog.ID}, eventIDs(everything), "a log of an unknown project only reaches an unfiltered stream")
	require.Equal(t, 1, env.projects.calls)
}

func TestEvents_Deliver_DoesNothingWithoutStreamsOrMatches(t *testing.T) {
	env := newEventsEnv()
	orgID := uuid.New()
	require.NoError(t, env.events.Deliver(context.Background(), []*auditlogmodels.Log{auditLog(orgID, "")}))
	kmsOnly := env.stream(t, orgID, `{"products":["kms"]}`)
	require.NoError(t, env.events.Deliver(context.Background(), []*auditlogmodels.Log{auditLog(orgID, "")}))
	require.Empty(t, env.outbox.Rows(kmsOnly.ID()))
	require.Empty(t, env.queue.jobs)
}

func TestEvents_AFailedWakeKeepsTheRows(t *testing.T) {
	env := newEventsEnv()
	orgID := uuid.New()
	stream := env.stream(t, orgID, `null`)
	env.queue.err = errors.New("redis down")

	require.NoError(t, env.events.Deliver(context.Background(), []*auditlogmodels.Log{auditLog(orgID, "")}))
	require.Len(t, env.outbox.Rows(stream.ID()), 1)

	env.debounce.err = errors.New("redis down")
	require.NoError(t, env.events.Deliver(context.Background(), []*auditlogmodels.Log{auditLog(orgID, "")}))
	require.Len(t, env.outbox.Rows(stream.ID()), 2)
}

func TestEvents_SessionActivityTargetsAndEnqueue(t *testing.T) {
	env := newEventsEnv()
	orgID := uuid.New()
	withOutput := env.stream(t, orgID, `{"pamSessionActivity":{"includeOutput":true}}`)
	withoutOutput := env.stream(t, orgID, `{"pamSessionActivity":{"includeOutput":false}}`)
	env.stream(t, orgID, `{"pamSessionActivity":null}`)
	env.stream(t, orgID, `null`)

	targets, err := env.events.ListActivityTargets(context.Background(), orgID)
	require.NoError(t, err)
	job := func(stream *models.Stream) service.FlushJob {
		return service.FlushJob{StreamID: stream.ID(), OrgID: orgID, Provider: "datadog"}
	}
	require.ElementsMatch(t, []service.ActivityTarget{
		{FlushJob: job(withOutput), IncludeOutput: true}, {FlushJob: job(withoutOutput), IncludeOutput: false},
	}, targets)

	eventID := uuid.New()
	rows := []service.EventRow{
		{FlushJob: job(withOutput), EventID: eventID, Payload: json.RawMessage(`{"id":"a"}`)},
		{FlushJob: job(withOutput), EventID: uuid.New(), Payload: json.RawMessage(`{"id":"b"}`)},
	}
	require.NoError(t, env.events.EnqueueStreamEvents(context.Background(), rows))
	require.NoError(t, env.events.EnqueueStreamEvents(context.Background(), rows[:1]))
	require.Len(t, env.outbox.Rows(withOutput.ID()), 2)
	require.Equal(t, []service.FlushJob{job(withOutput)}, env.queue.jobs)
	require.NoError(t, env.events.EnqueueStreamEvents(context.Background(), nil))
}
