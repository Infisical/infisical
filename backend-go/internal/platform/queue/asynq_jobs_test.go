package queue_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/platform/runmode"
)

func newService(t *testing.T, modes runmode.Modes) (*queue.Service, *miniredis.Miniredis) {
	t.Helper()
	server := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: server.Addr()})
	svc := queue.NewService(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), client)
	svc.SetRunModes(modes)
	t.Cleanup(func() {
		_ = svc.Close()
		_ = client.Close()
	})
	return svc, server
}

func start(t *testing.T, svc *queue.Service) {
	t.Helper()
	go func() { _ = svc.Start(queue.ServerConfig{}) }()
}

type payload struct {
	Value string `json:"value"`
}

func TestEnqueue_DeliversPayloadToTheQueueWorker(t *testing.T) {
	svc, _ := newService(t, runmode.All())
	got := make(chan *queue.Job, 1)
	require.NoError(t, svc.StartWorker(queue.QueueEventOutboxFlush, func(_ context.Context, job *queue.Job) error {
		got <- job
		return nil
	}, queue.WorkerOptions{}))
	start(t, svc)

	require.NoError(t, svc.Enqueue(context.Background(), queue.QueueEventOutboxFlush, queue.JobEventOutboxFlush,
		payload{Value: "a"}, queue.JobOptions{JobID: "job-1"}))

	select {
	case job := <-got:
		var decoded payload
		require.NoError(t, job.Decode(&decoded))
		require.Equal(t, "a", decoded.Value)
		require.Equal(t, "job-1", job.ID)
		require.Equal(t, queue.JobEventOutboxFlush, job.Name)
		require.Equal(t, 0, job.AttemptsMade)
		require.Equal(t, 1, job.MaxAttempts)
	case <-time.After(10 * time.Second):
		t.Fatal("job was not delivered")
	}
}

func TestEnqueue_SameJobIDIsAddedOnce(t *testing.T) {
	svc, _ := newService(t, runmode.All())
	var runs atomic.Int32
	require.NoError(t, svc.StartWorker(queue.QueueEventOutboxFlush, func(context.Context, *queue.Job) error {
		runs.Add(1)
		return nil
	}, queue.WorkerOptions{}))

	ctx := context.Background()
	for range 3 {
		require.NoError(t, svc.Enqueue(ctx, queue.QueueEventOutboxFlush, "job", nil, queue.JobOptions{JobID: "same"}))
	}
	start(t, svc)

	require.Eventually(t, func() bool { return runs.Load() == 1 }, 10*time.Second, 20*time.Millisecond)
	time.Sleep(300 * time.Millisecond)
	require.Equal(t, int32(1), runs.Load())
}

func TestWorker_RetriesUpToAttemptsThenRemovesTheJob(t *testing.T) {
	svc, _ := newService(t, runmode.All())
	var mu sync.Mutex
	var attempts []int
	require.NoError(t, svc.StartWorker(queue.QueueEventOutboxFlush, func(_ context.Context, job *queue.Job) error {
		mu.Lock()
		defer mu.Unlock()
		attempts = append(attempts, job.AttemptsMade)
		return errors.New("boom")
	}, queue.WorkerOptions{}))
	start(t, svc)

	ctx := context.Background()
	require.NoError(t, svc.Enqueue(ctx, queue.QueueEventOutboxFlush, "job", nil, queue.JobOptions{JobID: "retry", Attempts: 3}))

	require.Eventually(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(attempts) == 3
	}, 20*time.Second, 50*time.Millisecond)
	require.Equal(t, []int{0, 1, 2}, attempts)

	// removeOnFail: the ID is free again once the job has failed for good.
	require.Eventually(t, func() bool {
		if err := svc.Enqueue(ctx, queue.QueueEventOutboxFlush, "job", nil, queue.JobOptions{JobID: "retry"}); err != nil {
			return false
		}
		mu.Lock()
		defer mu.Unlock()
		return len(attempts) > 3
	}, 20*time.Second, 100*time.Millisecond)
}

func TestStartWorker_RejectsASecondWorkerForTheQueue(t *testing.T) {
	svc, _ := newService(t, runmode.All())
	handler := func(context.Context, *queue.Job) error { return nil }
	require.NoError(t, svc.StartWorker(queue.QueueEventOutboxFlush, handler, queue.WorkerOptions{}))
	err := svc.StartWorker(queue.QueueEventOutboxFlush, handler, queue.WorkerOptions{})
	require.EqualError(t, err, "event-outbox-flush queue is already initialized")
}

func TestRunModes_APIOnlyProducesButDoesNotConsume(t *testing.T) {
	svc, _ := newService(t, runmode.Modes{API: true})
	var runs atomic.Int32
	require.NoError(t, svc.StartWorker(queue.QueueEventOutboxFlush, func(context.Context, *queue.Job) error {
		runs.Add(1)
		return nil
	}, queue.WorkerOptions{}))
	start(t, svc)

	require.NoError(t, svc.Enqueue(context.Background(), queue.QueueEventOutboxFlush, "job", nil, queue.JobOptions{}))
	time.Sleep(1500 * time.Millisecond)
	require.Zero(t, runs.Load())
}

func TestRunModes_SecretScanningConsumesOnlyItsQueues(t *testing.T) {
	svc, _ := newService(t, runmode.Modes{SecretScanning: true})
	var general, scanning atomic.Int32
	require.NoError(t, svc.StartWorker(queue.QueueEventOutboxFlush, func(context.Context, *queue.Job) error {
		general.Add(1)
		return nil
	}, queue.WorkerOptions{}))
	require.NoError(t, svc.StartWorker(queue.QueueSecretScanningV2, func(context.Context, *queue.Job) error {
		scanning.Add(1)
		return nil
	}, queue.WorkerOptions{}))
	start(t, svc)

	ctx := context.Background()
	require.NoError(t, svc.Enqueue(ctx, queue.QueueEventOutboxFlush, "job", nil, queue.JobOptions{}))
	require.NoError(t, svc.Enqueue(ctx, queue.QueueSecretScanningV2, "job", nil, queue.JobOptions{}))

	require.Eventually(t, func() bool { return scanning.Load() == 1 }, 10*time.Second, 20*time.Millisecond)
	require.Zero(t, general.Load())
}

func TestUpsertJobScheduler_FiresTheTemplateJobAndStopsWhenRemoved(t *testing.T) {
	svc, _ := newService(t, runmode.All())
	var runs atomic.Int32
	names := make(chan string, 8)
	require.NoError(t, svc.StartWorker(queue.QueueEventOutboxFlush, func(_ context.Context, job *queue.Job) error {
		runs.Add(1)
		names <- job.Name
		return nil
	}, queue.WorkerOptions{}))
	start(t, svc)

	ctx := context.Background()
	require.NoError(t, svc.UpsertJobScheduler(ctx, queue.QueueEventOutboxFlush, "every-second",
		queue.Repeat{Every: time.Second}, queue.JobTemplate{Payload: payload{Value: "tick"}}))

	select {
	case name := <-names:
		require.Equal(t, "every-second", name, "the job name defaults to the scheduler id")
	case <-time.After(10 * time.Second):
		t.Fatal("scheduler never fired")
	}

	require.NoError(t, svc.RemoveJobScheduler(ctx, queue.QueueEventOutboxFlush, "every-second"))
	time.Sleep(1200 * time.Millisecond)
	settled := runs.Load()
	time.Sleep(2200 * time.Millisecond)
	require.Equal(t, settled, runs.Load())
}

func TestUpsertJobScheduler_RejectsInvalidRepeat(t *testing.T) {
	svc, server := newService(t, runmode.All())
	err := svc.UpsertJobScheduler(context.Background(), queue.QueueEventOutboxFlush, "bad", queue.Repeat{Pattern: "nope"}, queue.JobTemplate{})
	require.Error(t, err)
	require.Empty(t, server.Keys())
}

func TestStopJobByID_RemovesADelayedJobAndIgnoresMissingOnes(t *testing.T) {
	svc, _ := newService(t, runmode.All())
	var runs atomic.Int32
	require.NoError(t, svc.StartWorker(queue.QueueEventOutboxFlush, func(context.Context, *queue.Job) error {
		runs.Add(1)
		return nil
	}, queue.WorkerOptions{}))

	ctx := context.Background()
	require.NoError(t, svc.Enqueue(ctx, queue.QueueEventOutboxFlush, "job", nil, queue.JobOptions{JobID: "later", Delay: time.Second}))
	require.NoError(t, svc.StopJobByID(ctx, queue.QueueEventOutboxFlush, "later"))
	require.NoError(t, svc.StopJobByID(ctx, queue.QueueEventOutboxFlush, "never-existed"))
	start(t, svc)

	time.Sleep(2500 * time.Millisecond)
	require.Zero(t, runs.Load())
}
