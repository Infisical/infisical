// Package retry retries calls to rate-limited third-party APIs with exponential backoff.
package retry

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strconv"
	"syscall"
	"time"
)

const maxRateLimitWait = 60 * time.Second

// RateLimited is implemented by errors from APIs that answer 403 when rate limited (GitHub). Reset
// is the time the limit lifts (the x-ratelimit-reset header), zero when the API did not say.
type RateLimited interface {
	error
	StatusCode() int
	RateLimitReset() time.Time
}

// ResetFromHeader reads x-ratelimit-reset (Unix seconds); zero when absent or malformed.
func ResetFromHeader(h http.Header) time.Time {
	seconds, err := strconv.ParseInt(h.Get("x-ratelimit-reset"), 10, 64)
	if err != nil {
		return time.Time{}
	}
	return time.Unix(seconds, 0)
}

// Backoff retries a call up to MaxRetries more times, waiting BaseDelay * 2^attempt between tries.
// A 403 RateLimited error waits until its reset time instead (at least BaseDelay, at most a
// minute), including after the last attempt, as the TypeScript helper does.
type Backoff struct {
	MaxRetries int
	BaseDelay  time.Duration
	// Sleep and Now are replaced in tests.
	Sleep func(ctx context.Context, d time.Duration) error
	Now   func() time.Time
}

// Default is three retries starting at one second.
func Default() Backoff { return Backoff{MaxRetries: 3, BaseDelay: time.Second} }

// Do calls fn until it succeeds or the retries are used up, and returns the last error.
func (b Backoff) Do(ctx context.Context, fn func(ctx context.Context) error) error {
	sleep, now := b.Sleep, b.Now
	if sleep == nil {
		sleep = sleepContext
	}
	if now == nil {
		now = time.Now
	}

	var lastErr error
	for attempt := 0; attempt <= b.MaxRetries; attempt++ {
		lastErr = fn(ctx)
		if lastErr == nil {
			return nil
		}
		exponential := b.BaseDelay << attempt

		var limited RateLimited
		wait := time.Duration(-1)
		switch {
		case errors.As(lastErr, &limited) && limited.StatusCode() == http.StatusForbidden:
			wait = exponential
			if reset := limited.RateLimitReset(); !reset.IsZero() {
				wait = min(max(reset.Sub(now()), b.BaseDelay), maxRateLimitWait)
			}
		case attempt < b.MaxRetries:
			wait = exponential
		}
		if wait >= 0 {
			if err := sleep(ctx, wait); err != nil {
				return errors.Join(lastErr, err)
			}
		}
	}
	return lastErr
}

func sleepContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// IsTransientNetworkError reports a socket-level failure worth retrying: connection refused, reset
// or aborted, host or network unreachable, a timeout, or a hostname that did not resolve. It is the
// Go equivalent of the ECONNREFUSED/ENOTFOUND/ETIMEDOUT/ECONNRESET/ECONNABORTED/ENETUNREACH/
// EHOSTUNREACH codes the TypeScript backend retries on.
func IsTransientNetworkError(err error) bool {
	if err == nil {
		return false
	}
	for _, errno := range []syscall.Errno{
		syscall.ECONNREFUSED, syscall.ETIMEDOUT, syscall.ECONNRESET,
		syscall.ECONNABORTED, syscall.ENETUNREACH, syscall.EHOSTUNREACH,
	} {
		if errors.Is(err, errno) {
			return true
		}
	}
	var timeout interface{ Timeout() bool }
	if errors.As(err, &timeout) && timeout.Timeout() {
		return true
	}
	var dnsErr *net.DNSError
	return errors.As(err, &dnsErr) && dnsErr.IsNotFound
}
