package connectionqueue

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type httpError struct {
	status  int
	message string
}

func (e *httpError) Error() string   { return e.message }
func (e *httpError) HTTPStatus() int { return e.status }

type sleepLog struct {
	mu     sync.Mutex
	delays []time.Duration
}

func (s *sleepLog) sleep(ctx context.Context, d time.Duration) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.delays = append(s.delays, d)
	return ctx.Err()
}

func newQueue() (*Queue, *sleepLog) {
	q := New(Config{
		MaxConcurrentRequests: 2,
		BaseDelay:             time.Second,
		MaxDelay:              5 * time.Second,
		MaxRetries:            4,
		RateLimitStatusCodes:  []int{429, 503},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	log := &sleepLog{}
	q.sleep = log.sleep
	return q, log
}

func TestIsRateLimitError(t *testing.T) {
	q, _ := newQueue()
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"configured status", &httpError{429, "Too Many Requests"}, true},
		{"second configured status", &httpError{503, "unavailable"}, true},
		{"message mentions rate limit", &httpError{400, "API Rate Limit exceeded"}, true},
		{"message mentions throttling", &httpError{400, "Request was Throttled"}, true},
		{"wrapped http error", fmt.Errorf("list secrets: %w", &httpError{429, "slow down"}), true},
		{"other http error", &httpError{500, "boom"}, false},
		{"no response", &httpError{0, "connection reset"}, false},
		{"plain error mentioning rate limit", errors.New("rate limit"), false},
		{"nil", nil, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := q.IsRateLimitError(tc.err); got != tc.want {
				t.Fatalf("IsRateLimitError = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestRetry_BacksOffExponentiallyUpToMaxDelay(t *testing.T) {
	q, log := newQueue()
	calls := 0
	err := q.Retry(context.Background(), Call{Operation: "op", SyncID: "s"}, func(context.Context) error {
		calls++
		if calls <= 4 {
			return &httpError{429, "slow down"}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("Retry: %v", err)
	}
	if calls != 5 {
		t.Fatalf("calls = %d, want 5", calls)
	}
	want := []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 5 * time.Second}
	if fmt.Sprint(log.delays) != fmt.Sprint(want) {
		t.Fatalf("delays = %v, want %v", log.delays, want)
	}
}

func TestRetry_GivesUpAfterMaxRetries(t *testing.T) {
	q, log := newQueue()
	calls := 0
	limited := &httpError{429, "slow down"}
	err := q.Retry(context.Background(), Call{}, func(context.Context) error { calls++; return limited })
	if !errors.Is(err, limited) {
		t.Fatalf("err = %v, want the provider error", err)
	}
	if calls != 5 || len(log.delays) != 4 {
		t.Fatalf("calls = %d, sleeps = %d, want 5 and 4", calls, len(log.delays))
	}
}

func TestRetry_OtherErrorIsNotRetried(t *testing.T) {
	q, log := newQueue()
	calls := 0
	boom := errors.New("boom")
	err := q.Retry(context.Background(), Call{}, func(context.Context) error { calls++; return boom })
	if !errors.Is(err, boom) || calls != 1 || len(log.delays) != 0 {
		t.Fatalf("err = %v, calls = %d, sleeps = %d", err, calls, len(log.delays))
	}
}

func TestRetry_StopsWhenContextIsCancelled(t *testing.T) {
	q, _ := newQueue()
	ctx, cancel := context.WithCancel(context.Background())
	calls := 0
	err := q.Retry(ctx, Call{}, func(context.Context) error {
		calls++
		cancel()
		return &httpError{429, "slow down"}
	})
	if !errors.Is(err, context.Canceled) || calls != 1 {
		t.Fatalf("err = %v, calls = %d", err, calls)
	}
}

func TestEach_BoundsConcurrencyAndSettlesEveryItem(t *testing.T) {
	q, log := newQueue()
	var running, peak atomic.Int32
	boom := errors.New("boom")

	errs := q.Each(context.Background(), "op", "sync", 5, 0, func(_ context.Context, i int) error {
		now := running.Add(1)
		for {
			old := peak.Load()
			if now <= old || peak.CompareAndSwap(old, now) {
				break
			}
		}
		time.Sleep(5 * time.Millisecond)
		running.Add(-1)
		if i == 3 {
			return boom
		}
		return nil
	})

	if peak.Load() > 2 {
		t.Fatalf("peak concurrency = %d, want at most 2", peak.Load())
	}
	for i, err := range errs {
		if (i == 3) != (err != nil) {
			t.Fatalf("errs[%d] = %v", i, err)
		}
	}
	if !errors.Is(errs[3], boom) {
		t.Fatalf("errs[3] = %v", errs[3])
	}
	if len(log.delays) != 2 || log.delays[0] != pauseBetweenBatches {
		t.Fatalf("pauses = %v, want two pauses between three batches", log.delays)
	}
}

func TestEach_ExplicitLimitAndRetries(t *testing.T) {
	q, _ := newQueue()
	var attempts atomic.Int32
	errs := q.Each(context.Background(), "op", "sync", 3, 3, func(_ context.Context, i int) error {
		if i == 1 && attempts.Add(1) == 1 {
			return &httpError{429, "slow down"}
		}
		return nil
	})
	for i, err := range errs {
		if err != nil {
			t.Fatalf("errs[%d] = %v", i, err)
		}
	}
	if attempts.Load() != 2 {
		t.Fatalf("attempts for the limited item = %d, want 2", attempts.Load())
	}
}

func TestEach_CancelledContextFailsRemainingItems(t *testing.T) {
	q, _ := newQueue()
	ctx, cancel := context.WithCancel(context.Background())
	var ran atomic.Int32
	errs := q.Each(ctx, "op", "sync", 6, 2, func(context.Context, int) error {
		ran.Add(1)
		cancel()
		return nil
	})
	if ran.Load() != 2 {
		t.Fatalf("ran = %d, want only the first batch", ran.Load())
	}
	for i := 2; i < 6; i++ {
		if !errors.Is(errs[i], context.Canceled) {
			t.Fatalf("errs[%d] = %v, want context.Canceled", i, errs[i])
		}
	}
}

func TestEach_NoItems(t *testing.T) {
	q, _ := newQueue()
	if errs := q.Each(context.Background(), "op", "sync", 0, 0, nil); len(errs) != 0 {
		t.Fatalf("errs = %v", errs)
	}
}
