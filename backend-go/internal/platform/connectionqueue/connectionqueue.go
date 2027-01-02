// Package connectionqueue paces calls to a third-party API that rate limits:
// a bounded number of calls at a time, each retried with exponential backoff
// while the provider answers "slow down".
package connectionqueue

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const pauseBetweenBatches = 100 * time.Millisecond

// Config is one provider's limits. All fields are required.
type Config struct {
	MaxConcurrentRequests int
	BaseDelay             time.Duration
	MaxDelay              time.Duration
	MaxRetries            int
	RateLimitStatusCodes  []int
}

// HTTPError is what a provider client's errors must expose for IsRateLimitError
// to recognize them: the response status, or 0 when there was no response.
type HTTPError interface {
	error
	HTTPStatus() int
}

// Call says what is being retried, for the log line.
type Call struct {
	Operation  string
	Identifier string
	SyncID     string
}

type Queue struct {
	config Config
	logger *slog.Logger
	sleep  func(ctx context.Context, d time.Duration) error
}

func New(config Config, logger *slog.Logger) *Queue {
	return &Queue{config: config, logger: logger, sleep: Sleep}
}

// Sleep waits for d or until ctx is done.
func Sleep(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// IsRateLimitError reports whether err is a provider HTTP error that signals
// rate limiting, by status code or by message.
func (q *Queue) IsRateLimitError(err error) bool {
	var httpErr HTTPError
	if !errors.As(err, &httpErr) {
		return false
	}
	message := strings.ToLower(httpErr.Error())
	return slices.Contains(q.config.RateLimitStatusCodes, httpErr.HTTPStatus()) ||
		strings.Contains(message, "rate limit") ||
		strings.Contains(message, "throttl")
}

// Retry runs fn, and again after BaseDelay*2^n (capped at MaxDelay) each time it
// fails with a rate-limit error, up to MaxRetries retries. Any other error, and
// the error of the last attempt, is returned as is.
func (q *Queue) Retry(ctx context.Context, call Call, fn func(ctx context.Context) error) error {
	for retry := 0; ; retry++ {
		err := fn(ctx)
		if err == nil || !q.IsRateLimitError(err) || retry >= q.config.MaxRetries {
			return err
		}
		delay := q.delay(retry)
		q.logger.WarnContext(ctx, "Rate limit hit, retrying with exponential backoff",
			slog.String("syncId", call.SyncID),
			slog.String("operation", call.Operation),
			slog.String("identifier", call.Identifier),
			slog.Int("retryCount", retry+1),
			slog.Int64("delayMs", delay.Milliseconds()),
			slog.String("error", err.Error()),
		)
		if sleepErr := q.sleep(ctx, delay); sleepErr != nil {
			return sleepErr
		}
	}
}

func (q *Queue) delay(retry int) time.Duration {
	delay := q.config.BaseDelay
	for range retry {
		delay *= 2
		if delay >= q.config.MaxDelay {
			return q.config.MaxDelay
		}
	}
	return min(delay, q.config.MaxDelay)
}

// Each calls fn(ctx, i) for every i in [0, n), in batches of at most limit
// concurrent calls (MaxConcurrentRequests when limit is 0) with a short pause
// between batches, each call retried on rate limiting. It returns one error
// slot per index, nil where the call succeeded: like Promise.allSettled, a
// failure does not stop the rest. Canceling ctx fails the remaining indexes
// with ctx.Err().
func (q *Queue) Each(ctx context.Context, operation, syncID string, n, limit int, fn func(ctx context.Context, i int) error) []error {
	if limit <= 0 {
		limit = q.config.MaxConcurrentRequests
	}
	errs := make([]error, n)
	for start := 0; start < n; start += limit {
		end := min(start+limit, n)
		if err := ctx.Err(); err != nil {
			for i := start; i < n; i++ {
				errs[i] = err
			}
			return errs
		}
		q.logger.DebugContext(ctx, "Processing batch with rate limit protection",
			slog.String("syncId", syncID),
			slog.String("operation", operation),
			slog.Int("batchStart", start+1),
			slog.Int("batchEnd", end),
			slog.Int("totalItems", n),
		)
		var wg sync.WaitGroup
		for i := start; i < end; i++ {
			wg.Go(func() {
				call := Call{Operation: operation, Identifier: batchIdentifier(i), SyncID: syncID}
				errs[i] = q.Retry(ctx, call, func(ctx context.Context) error { return fn(ctx, i) })
			})
		}
		wg.Wait()
		if end < n {
			if err := q.sleep(ctx, pauseBetweenBatches); err != nil {
				continue
			}
		}
	}
	return errs
}

func batchIdentifier(i int) string {
	return "batch-" + strconv.Itoa(i+1)
}
