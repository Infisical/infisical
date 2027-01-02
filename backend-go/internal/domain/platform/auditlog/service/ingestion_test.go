package service

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlog/store"
	auditlogtest "github.com/infisical/api/internal/domain/platform/auditlog/testing"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeBuffer struct {
	entries     []auditlog.BufferedEntry
	lockedElse  bool
	trimmedThru string
}

func (f *fakeBuffer) WhileHoldingDrainLock(ctx context.Context, work func(context.Context) error) (bool, error) {
	if f.lockedElse {
		return false, nil
	}
	return true, work(ctx)
}

func (f *fakeBuffer) Collect(context.Context, int, int) ([]auditlog.BufferedEntry, string, error) {
	if len(f.entries) == 0 {
		return nil, "", nil
	}
	return f.entries, f.entries[len(f.entries)-1].BufferEntryID, nil
}

func (f *fakeBuffer) TrimThrough(_ context.Context, lastID string) error {
	f.trimmedThru = lastID
	return nil
}

func (f *fakeBuffer) add(data string) {
	f.entries = append(f.entries, auditlog.BufferedEntry{BufferEntryID: fmt.Sprintf("%d-0", len(f.entries)+1), Data: data})
}

func storable() string {
	return fmt.Sprintf(`{"id":%q,"orgId":"org","actor":{"type":"platform","metadata":{}},"event":{"type":"get-secret","metadata":{}},
		"createdAt":"2026-01-02T03:04:05.678Z","expiresAt":"2026-02-02T03:04:05.678Z"}`, uuid.NewString())
}

type fakeConsumer struct {
	delivered int
	err       error
}

func (f *fakeConsumer) Name() string { return "fake" }
func (f *fakeConsumer) Deliver(_ context.Context, logs []*models.Log) error {
	if f.err != nil {
		return f.err
	}
	f.delivered += len(logs)
	return nil
}

var discard = slog.New(slog.NewTextHandler(io.Discard, nil))

type fixture struct {
	buffer   *fakeBuffer
	logs     *auditlogtest.FakeStore
	consumer *fakeConsumer
	disabled bool
	svc      *Ingestion
}

func newFixture() *fixture {
	f := &fixture{buffer: &fakeBuffer{}, logs: auditlogtest.NewFakeStore(), consumer: &fakeConsumer{}}
	f.svc = NewIngestion(discard, &IngestionDeps{
		Buffer:          f.buffer,
		Runner:          pgtx.NewInMemoryRunner[store.Store](f.logs, f.logs.Snapshot),
		Backend:         models.BackendPostgres,
		Consumers:       []Consumer{f.consumer},
		StorageDisabled: func(context.Context) bool { return f.disabled },
	})
	return f
}

func TestDrain_StoresDeliversThenTrims(t *testing.T) {
	f := newFixture()
	f.buffer.add(storable())
	f.buffer.add(`{"corrupt":`)
	f.buffer.add(`{"id":"x","actor":{},"event":{}}`)
	f.buffer.add(storable())

	require.NoError(t, f.svc.Drain(t.Context()))
	require.Equal(t, 2, f.logs.Len(), "unreadable entries are skipped, not fatal")
	require.Equal(t, 2, f.consumer.delivered)
	require.Equal(t, "4-0", f.buffer.trimmedThru)

	require.NoError(t, f.svc.Drain(t.Context()), "a replayed batch is idempotent")
	require.Equal(t, 2, f.logs.Len())
}

func TestDrain_TrimsWhenEveryEntryIsSkipped(t *testing.T) {
	f := newFixture()
	f.buffer.add(`nope`)
	require.NoError(t, f.svc.Drain(t.Context()))
	require.Equal(t, "1-0", f.buffer.trimmedThru)
	require.Zero(t, f.consumer.delivered)
}

func TestDrain_StoreFailureLeavesBufferUntrimmed(t *testing.T) {
	f := newFixture()
	f.buffer.add(storable())
	f.logs.InsertErr = errors.New("db down")

	require.ErrorContains(t, f.svc.Drain(t.Context()), "db down")
	require.Empty(t, f.buffer.trimmedThru)
	require.Zero(t, f.consumer.delivered)
	require.Zero(t, f.logs.Len())
}

func TestDrain_ConsumerFailureLeavesBufferUntrimmed(t *testing.T) {
	f := newFixture()
	f.buffer.add(storable())
	f.consumer.err = errors.New("stream down")

	require.ErrorContains(t, f.svc.Drain(t.Context()), "stream down")
	require.Empty(t, f.buffer.trimmedThru)
}

func TestDrain_StorageDisabledStillDelivers(t *testing.T) {
	f := newFixture()
	f.disabled = true
	f.buffer.add(storable())

	require.NoError(t, f.svc.Drain(t.Context()))
	require.Zero(t, f.logs.Len())
	require.Equal(t, 1, f.consumer.delivered)
	require.Equal(t, "1-0", f.buffer.trimmedThru)
}

func TestDrain_AnotherPodHoldsTheLock(t *testing.T) {
	f := newFixture()
	f.buffer.lockedElse = true
	f.buffer.add(storable())
	require.NoError(t, f.svc.Drain(t.Context()))
	require.Zero(t, f.logs.Len())
	require.Empty(t, f.buffer.trimmedThru)
}

func TestPruneExpired(t *testing.T) {
	logs := auditlogtest.NewFakeStore()
	now := time.Now()
	batch := make([]*models.Log, 0, 6)
	for range 5 {
		log := auditlogtest.NewLog("org", now.Add(-48*time.Hour), "get-secret", nil)
		log.ExpiresAt = now.Add(-time.Hour)
		batch = append(batch, log)
	}
	batch = append(batch, auditlogtest.NewLog("org", now.Add(-time.Hour), "get-secret", nil))
	require.NoError(t, logs.InsertBatch(t.Context(), batch))
	retention := NewRetention(discard, pgtx.NewInMemoryRunner[store.Store](logs, logs.Snapshot))
	retention.pause = 0

	logs.DeleteErr = errors.New("db down")
	retention.PruneExpired(t.Context(), now)
	require.Equal(t, 6, logs.Len(), "gives up after repeated failures without deleting")

	logs.DeleteErr = nil
	retention.PruneExpired(t.Context(), now)
	require.Equal(t, 1, logs.Len())
}
