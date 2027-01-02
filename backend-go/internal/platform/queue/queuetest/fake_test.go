package queuetest_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/platform/queue/queuetest"
)

func TestFake_DrainRunsWaitingJobsOnceInOrder(t *testing.T) {
	fake := queuetest.New()
	ctx := context.Background()
	var seen []string
	require.NoError(t, fake.StartWorker("q", func(_ context.Context, job *queue.Job) error {
		var value string
		require.NoError(t, job.Decode(&value))
		seen = append(seen, value)
		return nil
	}, queue.WorkerOptions{}))

	require.NoError(t, fake.Enqueue(ctx, "q", "job", "a", queue.JobOptions{}))
	require.NoError(t, fake.Enqueue(ctx, "q", "job", "b", queue.JobOptions{}))
	require.NoError(t, fake.Enqueue(ctx, "unstarted", "job", "c", queue.JobOptions{}))
	require.Len(t, fake.Jobs(), 3)

	require.NoError(t, fake.Drain(ctx))
	require.Equal(t, []string{"a", "b"}, seen)
	require.Empty(t, fake.Jobs())
}

func TestFake_DropsAJobWhoseIDIsAlreadyWaiting(t *testing.T) {
	fake := queuetest.New()
	ctx := context.Background()
	require.NoError(t, fake.Enqueue(ctx, "q", "job", "first", queue.JobOptions{JobID: "id"}))
	require.NoError(t, fake.Enqueue(ctx, "q", "job", "second", queue.JobOptions{JobID: "id"}))
	require.NoError(t, fake.Enqueue(ctx, "q", "job", "third", queue.JobOptions{DeduplicationID: "d"}))
	require.NoError(t, fake.Enqueue(ctx, "q", "job", "fourth", queue.JobOptions{DeduplicationID: "d"}))

	jobs := fake.Jobs()
	require.Len(t, jobs, 2)
	require.JSONEq(t, `"first"`, string(jobs[0].Payload))
	require.JSONEq(t, `"third"`, string(jobs[1].Payload))
}

func TestFake_EnqueueErrLeavesQueueUnchanged(t *testing.T) {
	fake := queuetest.New()
	fake.EnqueueErr = errors.New("redis down")
	require.Error(t, fake.Enqueue(context.Background(), "q", "job", nil, queue.JobOptions{}))
	require.Empty(t, fake.Jobs())
}

func TestFake_SchedulersTickAndStartTwice(t *testing.T) {
	fake := queuetest.New()
	ctx := context.Background()
	ticks := 0
	handler := func(context.Context, *queue.Job) error { ticks++; return nil }
	require.NoError(t, fake.StartWorker("q", handler, queue.WorkerOptions{}))
	require.Error(t, fake.StartWorker("q", handler, queue.WorkerOptions{}))

	require.NoError(t, fake.UpsertJobScheduler(ctx, "q", "daily", queue.Repeat{Every: time.Hour}, queue.JobTemplate{}))
	scheduler, ok := fake.Scheduler("daily")
	require.True(t, ok)
	require.Equal(t, time.Hour, scheduler.Repeat.Every)

	require.NoError(t, fake.Tick(ctx, "q"))
	require.Equal(t, 1, ticks)

	require.NoError(t, fake.RemoveJobScheduler(ctx, "q", "daily"))
	_, ok = fake.Scheduler("daily")
	require.False(t, ok)
}

func TestFake_StopJobByIDRemovesOnlyThatJob(t *testing.T) {
	fake := queuetest.New()
	ctx := context.Background()
	require.NoError(t, fake.Enqueue(ctx, "q", "job", nil, queue.JobOptions{JobID: "a"}))
	require.NoError(t, fake.Enqueue(ctx, "q", "job", nil, queue.JobOptions{JobID: "b"}))
	require.NoError(t, fake.StopJobByID(ctx, "q", "a"))
	jobs := fake.Jobs()
	require.Len(t, jobs, 1)
	require.Equal(t, "b", jobs[0].Options.JobID)
}
