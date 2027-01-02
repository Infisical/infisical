// Package queuetest is the in-memory queue for domain tests: jobs wait until
// the test runs them.
package queuetest

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"

	"github.com/infisical/api/internal/platform/queue"
)

type QueuedJob struct {
	Queue   queue.Name
	Name    string
	Payload json.RawMessage
	Options queue.JobOptions
}

type Scheduler struct {
	Queue    queue.Name
	Repeat   queue.Repeat
	Template queue.JobTemplate
}

// Fake implements queue.Queue. A job with the ID (or deduplication ID) of a
// waiting job is dropped, as the real queue does.
type Fake struct {
	mu         sync.Mutex
	jobs       []QueuedJob
	handlers   map[queue.Name]queue.JobHandler
	schedulers map[string]Scheduler
	// EnqueueErr, when set, fails every Enqueue and leaves the queue unchanged.
	EnqueueErr error
}

var _ queue.Queue = (*Fake)(nil)

func New() *Fake {
	return &Fake{handlers: map[queue.Name]queue.JobHandler{}, schedulers: map[string]Scheduler{}}
}

func (f *Fake) Enqueue(_ context.Context, name queue.Name, jobName string, payload any, opts queue.JobOptions) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.EnqueueErr != nil {
		return f.EnqueueErr
	}
	var raw json.RawMessage
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return fmt.Errorf("queuetest: encoding payload: %w", err)
		}
		raw = encoded
	}
	for _, waiting := range f.jobs {
		if waiting.Queue != name {
			continue
		}
		sameJobID := opts.JobID != "" && waiting.Options.JobID == opts.JobID
		sameDedupID := opts.DeduplicationID != "" && waiting.Options.DeduplicationID == opts.DeduplicationID
		if sameJobID || sameDedupID {
			return nil
		}
	}
	f.jobs = append(f.jobs, QueuedJob{Queue: name, Name: jobName, Payload: raw, Options: opts})
	return nil
}

func (f *Fake) StartWorker(name queue.Name, handler queue.JobHandler, _ queue.WorkerOptions) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, exists := f.handlers[name]; exists {
		return fmt.Errorf("%s queue is already initialized", name)
	}
	f.handlers[name] = handler
	return nil
}

func (f *Fake) UpsertJobScheduler(_ context.Context, name queue.Name, schedulerID string, repeat queue.Repeat, template queue.JobTemplate) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.schedulers[schedulerID] = Scheduler{Queue: name, Repeat: repeat, Template: template}
	return nil
}

func (f *Fake) RemoveJobScheduler(_ context.Context, _ queue.Name, schedulerID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.schedulers, schedulerID)
	return nil
}

func (f *Fake) StopJobByID(_ context.Context, name queue.Name, jobID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	kept := f.jobs[:0]
	for _, job := range f.jobs {
		if job.Queue != name || job.Options.JobID != jobID {
			kept = append(kept, job)
		}
	}
	f.jobs = kept
	return nil
}

// Jobs returns a copy of the waiting jobs, in enqueue order.
func (f *Fake) Jobs() []QueuedJob {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]QueuedJob(nil), f.jobs...)
}

// Scheduler returns the repeatable job registered under schedulerID.
func (f *Fake) Scheduler(schedulerID string) (Scheduler, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	scheduler, ok := f.schedulers[schedulerID]
	return scheduler, ok
}

// Tick runs a started queue's handler once with no payload, the way a scheduler fire would.
func (f *Fake) Tick(ctx context.Context, name queue.Name) error {
	f.mu.Lock()
	handler := f.handlers[name]
	f.mu.Unlock()
	if handler == nil {
		return nil
	}
	return handler(ctx, &queue.Job{Queue: name, MaxAttempts: 1})
}

// Drain runs every waiting job once, in order, and returns the first handler
// error. Jobs on queues without a worker are discarded.
func (f *Fake) Drain(ctx context.Context) error {
	f.mu.Lock()
	jobs := f.jobs
	f.jobs = nil
	f.mu.Unlock()

	var first error
	for _, job := range jobs {
		f.mu.Lock()
		handler := f.handlers[job.Queue]
		f.mu.Unlock()
		if handler == nil {
			continue
		}
		err := handler(ctx, &queue.Job{
			ID: job.Options.JobID, Queue: job.Queue, Name: job.Name, Payload: job.Payload,
			MaxAttempts: max(job.Options.Attempts, 1),
		})
		if err != nil && first == nil {
			first = err
		}
	}
	return first
}
