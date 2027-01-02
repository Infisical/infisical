package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"slices"
	"strings"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

const (
	maxBatchesPerFlush = 10
	claimBatchSize     = 100

	staleClaimThreshold = 10 * time.Minute

	deliveredRetention = 24 * time.Hour
	failedRetention    = 30 * 24 * time.Hour

	pruneBatchSize  = 5000
	pruneMaxBatches = 20

	staleSweepBatchSize  = 1000
	staleSweepMaxBatches = 10

	commitAttempts = 3

	maxConcurrentFlushEnqueues = 10
)

var errHandleTimeout = errors.New("consumer handle timeout")

func toEvent(entry *models.Entry) Event {
	return Event{
		SpecVersion: "1.0", ID: entry.EventID(), Source: models.SourceOf(entry.EventType()), Type: entry.EventType(),
		Time: entry.OccurredAt(), Data: entry.Payload(), IsFinalAttempt: entry.IsFinalAttempt(),
	}
}

// RelayDueEvents queues a flush for every consumer with due events. It only
// sees consumers registered in this process; entries for other names wait.
func (s *Service) RelayDueEvents(ctx context.Context) error {
	consumers, err := s.deps.Store.FindDueConsumers(ctx, s.consumerNames())
	if err != nil {
		return err
	}
	group, groupCtx := errgroup.WithContext(ctx)
	group.SetLimit(maxConcurrentFlushEnqueues)
	for _, consumer := range consumers {
		group.Go(func() error { return s.enqueueFlush(groupCtx, consumer) })
	}
	if err := group.Wait(); err != nil {
		return err
	}

	if s.deps.Metrics.Enabled() {
		ages, err := s.deps.Store.FindOldestPendingAges(ctx)
		if err != nil {
			return err
		}
		s.deps.Metrics.RecordOldestPending(ages)
	}
	return nil
}

// enqueueFlush uses the consumer as the job ID, so one flush runs per consumer
// and a repeat enqueue is dropped. Retry state lives on the entry, so the job
// gets a single attempt: the queue owns latency, not correctness.
func (s *Service) enqueueFlush(ctx context.Context, consumer string) error {
	return s.deps.Queue.Enqueue(ctx, queue.QueueEventOutboxFlush, queue.JobEventOutboxFlush,
		flushPayload{Consumer: consumer}, queue.JobOptions{JobID: "outbox-flush-" + consumer, Attempts: 1})
}

// DrainResult says what a Drain did.
type DrainResult struct {
	Handled int
	// UnknownConsumer is set when no consumer is registered under the name; its entries are left untouched.
	UnknownConsumer bool
}

// Drain delivers a consumer's due events now. It is bounded so a deep backlog
// cannot hog a worker; the next relay tick picks up the rest.
func (s *Service) Drain(ctx context.Context, consumerName string) (DrainResult, error) {
	consumer := s.consumer(consumerName)
	if consumer == nil {
		s.logger.ErrorContext(ctx, fmt.Sprintf("event-outbox: no consumer registered under '%s'; leaving its events untouched", consumerName))
		return DrainResult{UnknownConsumer: true}, nil
	}

	handled := 0
	for range maxBatchesPerFlush {
		claim, err := s.deps.Store.ClaimBatch(ctx, consumerName, claimBatchSize)
		if err != nil {
			return DrainResult{Handled: handled}, err
		}
		if claim.IsEmpty() {
			break
		}
		results := s.handleClaimed(ctx, consumer, claim)
		if err := s.settle(ctx, consumerName, claim, results); err != nil {
			return DrainResult{Handled: handled}, err
		}
		handled += len(claim.Entries())
	}
	return DrainResult{Handled: handled}, nil
}

// handleClaimed runs the consumer on a batch. A heartbeat keeps the claim
// fresh so a slow batch can outlive the stale threshold without being
// delivered twice. The timeout is the backstop for a Handle that never
// returns: it cancels the context and stops waiting, but a consumer that
// ignores cancellation may still deliver, and then deliver again on retry.
func (s *Service) handleClaimed(ctx context.Context, consumer Consumer, claim *models.Claim) []models.Result {
	entries := claim.Entries()
	events := make([]Event, len(entries))
	for i, entry := range entries {
		events[i] = toEvent(entry)
	}

	handleCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	heartbeatDone := make(chan struct{})
	go func() {
		defer close(heartbeatDone)
		ticker := time.NewTicker(s.timing.ClaimHeartbeat)
		defer ticker.Stop()
		for {
			select {
			case <-handleCtx.Done():
				return
			case <-ticker.C:
				if err := s.deps.Store.ExtendClaim(handleCtx, claim); err != nil && handleCtx.Err() == nil {
					s.logger.WarnContext(ctx, fmt.Sprintf("event-outbox: failed to extend a claim [consumer=%s]", consumer.Name()), slog.Any("error", err))
				}
			}
		}
	}()
	defer func() {
		cancel()
		<-heartbeatDone
	}()

	type outcome struct {
		results []models.Result
		err     error
	}
	done := make(chan outcome, 1)
	go func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				done <- outcome{err: fmt.Errorf("consumer panicked: %v", recovered)}
			}
		}()
		results, err := consumer.Handle(handleCtx, events)
		done <- outcome{results: results, err: err}
	}()

	var handleErr error
	timer := time.NewTimer(s.timing.HandleTimeout)
	defer timer.Stop()
	select {
	case got := <-done:
		if got.err == nil {
			return got.results
		}
		handleErr = got.err
		s.logger.ErrorContext(ctx, fmt.Sprintf("event-outbox: consumer '%s' threw while handling a batch", consumer.Name()), slog.Any("error", got.err))
	case <-timer.C:
		handleErr = fmt.Errorf("Consumer '%s' did not finish handling the batch within %ds: %w",
			consumer.Name(), int(s.timing.HandleTimeout.Seconds()), errHandleTimeout)
		s.logger.ErrorContext(ctx, fmt.Sprintf("event-outbox: consumer '%s' timed out on a batch of %d; retrying it later [timeoutMs=%d]",
			consumer.Name(), len(entries), s.timing.HandleTimeout.Milliseconds()))
	}

	message := strings.TrimSuffix(handleErr.Error(), ": "+errHandleTimeout.Error())
	results := make([]models.Result, len(entries))
	for i, entry := range entries {
		results[i] = models.Result{EventID: entry.EventID(), Status: models.ResultRetry, Error: message}
	}
	return results
}

func (s *Service) settle(ctx context.Context, consumer string, claim *models.Claim, results []models.Result) error {
	entries := claim.Entries()
	claim.Settle(results)

	now := s.deps.Now()
	for _, entry := range entries {
		s.deps.Metrics.RecordLag(entry.Consumer(), entry.Status(), now.Sub(entry.OccurredAt()))
	}

	settled, err := s.saveSettledWithRetry(ctx, consumer, claim)
	if err != nil {
		return err
	}
	if settled < len(entries) {
		s.logger.WarnContext(ctx, fmt.Sprintf("event-outbox: settled %d of %d row(s); the rest were no longer held by this claim [consumer=%s]",
			settled, len(entries), consumer))
	}

	var reasons []string
	failed := 0
	for _, entry := range entries {
		if entry.Status() != models.StatusFailed {
			continue
		}
		failed++
		reason := entry.LastError()
		if reason == "" {
			reason = "unknown"
		}
		if !slices.Contains(reasons, reason) {
			reasons = append(reasons, reason)
		}
	}
	if failed > 0 {
		s.deps.Metrics.RecordExhausted(consumer, failed)
		s.logger.ErrorContext(ctx, fmt.Sprintf("event-outbox: gave up on %d event(s) [consumer=%s]: %s", failed, consumer, strings.Join(reasons, " | ")))
	}
	return nil
}

// saveSettledWithRetry retries a transient failure here: the consumer already
// delivered, and leaving it to the sweeper would deliver the batch again.
func (s *Service) saveSettledWithRetry(ctx context.Context, consumer string, claim *models.Claim) (int, error) {
	for attempt := 1; ; attempt++ {
		var settled int
		err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
			var err error
			settled, err = st.Outbox.SaveSettled(ctx, claim)
			return err
		})
		if err == nil {
			return settled, nil
		}
		if attempt >= commitAttempts {
			return 0, err
		}
		s.logger.WarnContext(ctx, fmt.Sprintf("event-outbox: failed to commit results, retrying [attempt=%d] [consumer=%s]", attempt, consumer), slog.Any("error", err))
		select {
		case <-ctx.Done():
			return 0, ctx.Err()
		case <-time.After(s.timing.CommitRetryDelay * time.Duration(attempt)):
		}
	}
}

// SweepStaleClaims recycles claims whose worker stopped reporting: the entry
// is retried later, or failed when that was its last attempt. A consumer never
// hears about those give-ups.
func (s *Service) SweepStaleClaims(ctx context.Context) error {
	retried := 0
	failedByConsumer := map[string]int{}
	var consumers []string
	failed := 0

	for range staleSweepMaxBatches {
		var expired []*models.Entry
		err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
			stale, err := st.Outbox.LockStaleClaims(ctx, staleClaimThreshold, staleSweepBatchSize)
			if err != nil || len(stale) == 0 {
				return err
			}
			for _, entry := range stale {
				entry.ExpireClaim()
			}
			expired = stale
			return st.Outbox.SaveExpired(ctx, stale)
		})
		if err != nil {
			return err
		}
		for _, entry := range expired {
			if entry.Status() != models.StatusFailed {
				retried++
				continue
			}
			if _, seen := failedByConsumer[entry.Consumer()]; !seen {
				consumers = append(consumers, entry.Consumer())
			}
			failedByConsumer[entry.Consumer()]++
			failed++
		}
		if len(expired) < staleSweepBatchSize {
			break
		}
	}

	thresholdMs := staleClaimThreshold.Milliseconds()
	for _, consumer := range consumers {
		count := failedByConsumer[consumer]
		s.deps.Metrics.RecordExhausted(consumer, count)
		s.logger.ErrorContext(ctx, fmt.Sprintf("event-outbox: gave up on %d event(s) whose worker never reported back [consumer=%s] [thresholdMs=%d]", count, consumer, thresholdMs))
	}
	if retried > 0 || failed > 0 {
		s.logger.WarnContext(ctx, fmt.Sprintf("event-outbox: recovered stale claims [retried=%d] [failed=%d] [thresholdMs=%d]", retried, failed, thresholdMs))
	}
	return nil
}

// PruneTerminalRows deletes delivered entries older than a day and failed ones older than thirty.
func (s *Service) PruneTerminalRows(ctx context.Context) error {
	now := s.deps.Now()
	deleted := 0
	for range pruneMaxBatches {
		removed, err := s.deps.Store.DeleteTerminalOlderThan(ctx, now.Add(-deliveredRetention), now.Add(-failedRetention), pruneBatchSize)
		if err != nil {
			return err
		}
		deleted += removed
		if removed < pruneBatchSize {
			break
		}
	}
	if deleted > 0 {
		s.logger.InfoContext(ctx, fmt.Sprintf("event-outbox: pruned terminal rows [deleted=%d]", deleted))
	}
	return nil
}

// startRelay polls for due events on a timer rather than a cron job, because
// it needs a sub-minute cadence; SKIP LOCKED and the flush job ID already make
// concurrent pollers safe. The loop runs the tick itself, so ticks never overlap.
func (s *Service) startRelay() {
	stop := make(chan struct{})
	s.mu.Lock()
	s.relayStop = stop
	s.mu.Unlock()

	s.relayDone.Go(func() {
		select {
		case <-stop:
			return
		case <-time.After(rand.N(s.timing.RelayStartJitter)):
		}
		ticker := time.NewTicker(s.timing.RelayInterval)
		defer ticker.Stop()
		for {
			ctx, cancel := context.WithCancel(context.Background())
			finished := make(chan struct{})
			go func() {
				select {
				case <-stop:
					cancel()
				case <-finished:
				}
			}()
			if err := s.RelayDueEvents(ctx); err != nil && ctx.Err() == nil {
				s.logger.ErrorContext(ctx, "event-outbox: relay tick failed", slog.Any("error", err))
			}
			close(finished)
			cancel()

			select {
			case <-stop:
				return
			case <-ticker.C:
			}
		}
	})
}
