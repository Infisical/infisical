package service

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	accesstokenqueuetest "github.com/infisical/api/internal/domain/platform/accesstokenqueue/testing"
	"github.com/infisical/api/internal/platform/keystore"
)

type enqueued struct {
	job   StatusUpdateJob
	delay time.Duration
}

type fakeQueue struct {
	jobs []enqueued
	err  error
}

func (q *fakeQueue) EnqueueStatusUpdate(_ context.Context, job StatusUpdateJob, delay time.Duration) error {
	if q.err != nil {
		return q.err
	}
	q.jobs = append(q.jobs, enqueued{job: job, delay: delay})
	return nil
}

type fixture struct {
	svc   *Service
	store *accesstokenqueuetest.FakeStore
	keys  *keystore.MemoryKeyStore
	queue *fakeQueue
	now   time.Time
}

func newFixture() *fixture {
	f := &fixture{
		store: accesstokenqueuetest.NewFakeStore(), keys: keystore.NewMemoryKeyStore(), queue: &fakeQueue{},
		now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC),
	}
	f.svc = New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{Store: f.store, KeyStore: f.keys, Queue: f.queue})
	f.svc.now = func() time.Time { return f.now }
	return f
}

func TestUpdateServiceTokenStatus_CachesUseAndSchedulesFlush(t *testing.T) {
	f := newFixture()
	id := f.store.AddServiceToken("token-1")

	if err := f.svc.UpdateServiceTokenStatus(t.Context(), id); err != nil {
		t.Fatalf("UpdateServiceTokenStatus: %v", err)
	}
	cached, _ := f.keys.GetItem(t.Context(), "service-token-status:token-1")
	if cached != `{"lastUpdatedAt":"2026-01-02T03:04:05Z"}` {
		t.Fatalf("cached status = %s", cached)
	}
	if len(f.queue.jobs) != 1 || f.queue.jobs[0].job.ServiceTokenID != id || !f.queue.jobs[0].job.EnqueuedAt.Equal(f.now) {
		t.Fatalf("queued %+v, want one job for the token", f.queue.jobs)
	}
	if d := f.queue.jobs[0].delay; d < 50*time.Second || d >= 70*time.Second {
		t.Fatalf("delay = %v, want 60s give or take 10s", d)
	}
	if got, _ := f.store.FindServiceTokenLastUsed(t.Context(), id); got != nil {
		t.Fatalf("the row was written on the request path: %v", got)
	}
}

func TestUpdateServiceTokenStatus_QueueFailureLeavesRowUnchanged(t *testing.T) {
	f := newFixture()
	id := f.store.AddServiceToken("token-1")
	f.queue.err = errors.New("redis down")

	if err := f.svc.UpdateServiceTokenStatus(t.Context(), id); err == nil {
		t.Fatal("want an error when the flush cannot be scheduled")
	}
	if got, _ := f.store.FindServiceTokenLastUsed(t.Context(), id); got != nil {
		t.Fatalf("lastUsed = %v, want it unchanged", got)
	}
}

func TestHandleStatusUpdate_WritesNewestCachedUse(t *testing.T) {
	f := newFixture()
	id := f.store.AddServiceToken("token-1")
	if err := f.svc.UpdateServiceTokenStatus(t.Context(), id); err != nil {
		t.Fatalf("UpdateServiceTokenStatus: %v", err)
	}
	first := f.queue.jobs[0].job
	f.now = f.now.Add(40 * time.Second)
	if err := f.svc.UpdateServiceTokenStatus(t.Context(), id); err != nil {
		t.Fatalf("UpdateServiceTokenStatus: %v", err)
	}

	if err := f.svc.HandleStatusUpdate(t.Context(), first); err != nil {
		t.Fatalf("HandleStatusUpdate: %v", err)
	}
	got, _ := f.store.FindServiceTokenLastUsed(t.Context(), id)
	if got == nil || !got.Equal(f.now) {
		t.Fatalf("lastUsed = %v, want the later use %v", got, f.now)
	}
}

func TestHandleStatusUpdate_FallsBackToEnqueueTimeWhenKeyExpired(t *testing.T) {
	f := newFixture()
	id := f.store.AddServiceToken("token-1")

	if err := f.svc.HandleStatusUpdate(t.Context(), StatusUpdateJob{ServiceTokenID: id, EnqueuedAt: f.now}); err != nil {
		t.Fatalf("HandleStatusUpdate: %v", err)
	}
	got, _ := f.store.FindServiceTokenLastUsed(t.Context(), id)
	if got == nil || !got.Equal(f.now) {
		t.Fatalf("lastUsed = %v, want the enqueue time %v", got, f.now)
	}
}

func TestHandleStatusUpdate_CorruptStatusLeavesRowUnchanged(t *testing.T) {
	f := newFixture()
	id := f.store.AddServiceToken("token-1")
	if err := f.keys.SetItemWithExpiry(t.Context(), StatusKey(id), time.Minute, "not json"); err != nil {
		t.Fatal(err)
	}

	if err := f.svc.HandleStatusUpdate(t.Context(), StatusUpdateJob{ServiceTokenID: id, EnqueuedAt: f.now}); err == nil {
		t.Fatal("want an error for an unreadable status")
	}
	if got, _ := f.store.FindServiceTokenLastUsed(t.Context(), id); got != nil {
		t.Fatalf("lastUsed = %v, want it unchanged", got)
	}
}
