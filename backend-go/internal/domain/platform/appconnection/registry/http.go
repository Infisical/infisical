package registry

import (
	"context"
	"errors"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"strconv"
	"syscall"
	"time"

	"github.com/infisical/api/internal/platform/egress"
)

const maxProviderRetries = 3

func (d *Deps) Get(req *http.Request) (*http.Response, error) {
	for attempt := 0; ; attempt++ {
		res, err := d.HTTPClient.Do(req)
		if attempt == maxProviderRetries || !retryableProviderResponse(res, err) {
			return res, err
		}
		delay := (200 * time.Millisecond) << attempt
		if res != nil {
			if value := res.Header.Get("Retry-After"); value != "" {
				delay = max(delay, retryAfter(value))
			}
			_ = res.Body.Close() //nolint:errcheck // A retry discards this response even if closing it fails.
		}
		delay += time.Duration(rand.Int64N(int64(delay/5) + 1))
		timer := time.NewTimer(delay)
		select {
		case <-req.Context().Done():
			timer.Stop()
			return nil, req.Context().Err()
		case <-timer.C:
		}
	}
}

func retryableProviderResponse(res *http.Response, err error) bool {
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, egress.ErrResponseTooLarge) {
			return false
		}
		var dnsErr *net.DNSError
		var netErr net.Error
		return (errors.As(err, &dnsErr) && !dnsErr.IsNotFound) ||
			(errors.As(err, &netErr) && netErr.Timeout()) ||
			errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.ECONNRESET) ||
			errors.Is(err, io.EOF)
	}
	return res.StatusCode == http.StatusTooManyRequests || (res.StatusCode >= 500 && res.StatusCode <= 599)
}

func retryAfter(value string) time.Duration {
	const maxRetryAfter = 30 * time.Second
	if seconds, err := strconv.ParseInt(value, 10, 64); err == nil {
		return time.Duration(max(0, min(seconds, int64(maxRetryAfter/time.Second)))) * time.Second
	}
	if at, err := http.ParseTime(value); err == nil {
		return min(time.Until(at), maxRetryAfter)
	}
	return 0
}
