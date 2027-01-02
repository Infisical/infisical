package queue

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/robfig/cron/v3"
)

// Name is a named queue (QueueName in the TS backend). Each has its own
// workers and concurrency.
type Name string

// Job is what a worker receives.
type Job struct {
	ID      string
	Queue   Name
	Name    string
	Payload json.RawMessage
	// AttemptsMade counts earlier failed attempts; 0 on the first run.
	AttemptsMade int
	MaxAttempts  int
}

// Decode unmarshals the job payload into v.
func (j *Job) Decode(v any) error {
	if len(j.Payload) == 0 {
		return nil
	}
	if err := json.Unmarshal(j.Payload, v); err != nil {
		return fmt.Errorf("queue: decoding payload of job %s on %s: %w", j.Name, j.Queue, err)
	}
	return nil
}

type JobHandler func(ctx context.Context, job *Job) error

type BackoffType string

const (
	BackoffFixed       BackoffType = "fixed"
	BackoffExponential BackoffType = "exponential"
)

// Backoff is the wait before a retry: Delay every time when fixed,
// Delay * 2^(attemptsMade-1) when exponential.
type Backoff struct {
	Type  BackoffType
	Delay time.Duration
}

func (b Backoff) delayAfter(attemptsMade int) time.Duration {
	if b.Type != BackoffExponential {
		return b.Delay
	}
	return b.Delay << min(max(attemptsMade-1, 0), 30)
}

// Repeat fires a job on a cron pattern (UTC, five fields or six with leading
// seconds) or every fixed interval. Exactly one of the two is set.
type Repeat struct {
	Pattern string
	Every   time.Duration
}

var cronParser = cron.NewParser(cron.SecondOptional | cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow | cron.Descriptor)

func (r Repeat) validate() error {
	switch {
	case r.Pattern != "" && r.Every != 0:
		return errors.New("queue: a repeat takes a pattern or an interval, not both")
	case r.Pattern != "":
		if _, err := cronParser.Parse(r.Pattern); err != nil {
			return fmt.Errorf("queue: invalid repeat pattern %q: %w", r.Pattern, err)
		}
		return nil
	case r.Every > 0:
		return nil
	default:
		return errors.New("queue: a repeat needs a pattern or a positive interval")
	}
}

// next is the first fire time strictly after t. Intervals are aligned to the
// epoch so every instance computes the same fire times.
func (r Repeat) next(t time.Time) time.Time {
	if r.Pattern != "" {
		schedule, err := cronParser.Parse(r.Pattern)
		if err != nil {
			return time.Time{}
		}
		return schedule.Next(t.UTC())
	}
	every := r.Every.Milliseconds()
	if every <= 0 {
		return time.Time{}
	}
	return time.UnixMilli((t.UnixMilli()/every + 1) * every)
}

// JobOptions mirror the BullMQ job options the TS backend uses. The zero
// value is one attempt, run now, removed when it completes or fails.
type JobOptions struct {
	// JobID dedupes: a job whose ID is already waiting, delayed, running or retained is not added again.
	JobID string
	// DeduplicationID drops the job while another with the same ID has not finished.
	DeduplicationID string
	Delay           time.Duration
	// Attempts is the total number of tries, 1 when zero.
	Attempts int
	Backoff  *Backoff
	// KeepCompleted retains a completed job, and so its JobID, for this long (removeOnComplete age).
	KeepCompleted time.Duration
	// KeepFailed retains a job that used up its attempts (removeOnFail: false); its JobID stays taken.
	KeepFailed bool
	// Repeat turns the call into a repeatable job keyed by JobID (or the job name).
	Repeat *Repeat
}

func (o JobOptions) maxAttempts() int { return max(o.Attempts, 1) }

// RateLimit caps a queue's workers in this process to Max jobs per Duration.
type RateLimit struct {
	Max      int
	Duration time.Duration
}

type WorkerOptions struct {
	// Concurrency is how many jobs run at once in this process, 1 when zero.
	Concurrency int
	Limiter     *RateLimit
}

// JobTemplate is the job a scheduler produces on every fire.
type JobTemplate struct {
	// Name defaults to the scheduler ID.
	Name    string
	Payload any
	Options JobOptions
}

// Producer is what code that only enqueues depends on. It works in every run mode.
type Producer interface {
	Enqueue(ctx context.Context, queue Name, jobName string, payload any, opts JobOptions) error
}

// Queue is the domain-facing queue (TDomainQueue in the TS backend).
type Queue interface {
	Producer
	// StartWorker registers the queue's handler. It consumes only in a run
	// mode that owns the queue; starting a queue twice is an error.
	StartWorker(queue Name, handler JobHandler, opts WorkerOptions) error
	// UpsertJobScheduler creates or replaces a repeatable job.
	UpsertJobScheduler(ctx context.Context, queue Name, schedulerID string, repeat Repeat, template JobTemplate) error
	RemoveJobScheduler(ctx context.Context, queue Name, schedulerID string) error
	// StopJobByID removes a job that has not started; a missing job is not an error.
	StopJobByID(ctx context.Context, queue Name, jobID string) error
}

// SecretScanningQueues are consumed in the secret-scanning run mode; every
// other queue belongs to general-workers.
var SecretScanningQueues = []Name{
	QueueSecretScanningV2,
	QueueSecretScanningV2FullScan,
	QueueSecretScanningV2RealtimeScan,
	QueueSecretFullRepoScan,
	QueueSecretPushEventScan,
}
