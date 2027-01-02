package queue

import (
	"context"
	"errors"
	"fmt"
	"net"
	"testing"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

func TestErrorType(t *testing.T) {
	cases := []struct {
		err  error
		want string
	}{
		{errors.New("boom"), "unknown"},
		{fmt.Errorf("job: %w", context.DeadlineExceeded), "timeout"},
		{context.Canceled, "client_closed"},
		{&net.DNSError{Err: "no such host"}, "network"},
		{errutil.DatabaseErr("Failed to load"), "db"},
		{errutil.BadRequest("bad"), "validation"},
		{errutil.Unauthorized("no"), "auth"},
		{errutil.Forbidden("no"), "permission"},
		{errutil.NotFound("gone"), "not_found"},
		{errutil.RateLimit("slow down"), "rate_limit"},
		{errutil.InternalServer("oops"), "internal"},
	}
	for _, tc := range cases {
		if got := errorType(tc.err); got != tc.want {
			t.Errorf("errorType(%v) = %q, want %q", tc.err, got, tc.want)
		}
	}
}

func TestJobMetricsRecord_AcceptsEveryOutcome(t *testing.T) {
	metrics, err := newJobMetrics()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	metrics.record(context.Background(), &jobRun{queue: "q", job: "j", startedAt: now, enqueuedAt: now.Add(-time.Second), delay: time.Minute})
	metrics.record(context.Background(), &jobRun{queue: "q", job: "j", startedAt: now})
	metrics.record(context.Background(), &jobRun{queue: "q", job: "j", startedAt: now, err: errors.New("boom"), exhausted: true})
}
