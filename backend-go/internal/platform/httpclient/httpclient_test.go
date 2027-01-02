package httpclient

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/infisical/api/internal/platform/egress"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func newTestClient(opts ...Option) *Client {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	noDelay := WithRetries(DefaultRetries, func(int) time.Duration { return 0 })
	return New(logger, egress.Policy{AllowInternal: true}, append([]Option{noDelay}, opts...)...)
}

func TestIsRetryable(t *testing.T) {
	assert.True(t, IsRetryable(429, nil), "a backoff can recover from throttling")
	assert.True(t, IsRetryable(503, nil))
	assert.True(t, IsRetryable(0, errors.New("connection reset by peer")))
	assert.False(t, IsRetryable(400, nil))
	assert.False(t, IsRetryable(404, nil))
	assert.False(t, IsRetryable(200, nil))
	assert.False(t, IsRetryable(0, &ResponseTooLargeError{LimitBytes: 1024}))
	assert.False(t, IsRetryable(0, context.Canceled))
}

func TestDo_RetriesThrottledAndFailedResponses(t *testing.T) {
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		assert.Equal(t, "payload", string(body), "the body is sent again on every attempt")
		if hits.Add(1) < 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte("ok"))
	}))
	defer server.Close()

	res, err := newTestClient().Do(context.Background(), &Request{Method: http.MethodPost, URL: server.URL, Body: []byte("payload")})

	require.NoError(t, err)
	assert.Equal(t, 200, res.StatusCode)
	assert.Equal(t, "ok", string(res.Body))
	assert.EqualValues(t, 3, hits.Load())
}

func TestDo_ReturnsTheLastResponseWhenRetriesRunOut(t *testing.T) {
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer server.Close()

	res, err := newTestClient().Do(context.Background(), &Request{URL: server.URL})

	require.NoError(t, err)
	assert.Equal(t, 429, res.StatusCode)
	assert.EqualValues(t, 1+DefaultRetries, hits.Load())
}

func TestDo_DoesNotRetryClientErrorsOrWhenAskedNotTo(t *testing.T) {
	var hits atomic.Int32
	status := http.StatusNotFound
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(status)
	}))
	defer server.Close()

	res, err := newTestClient().Do(context.Background(), &Request{URL: server.URL})
	require.NoError(t, err)
	assert.Equal(t, 404, res.StatusCode)
	assert.EqualValues(t, 1, hits.Load())

	hits.Store(0)
	status = http.StatusBadGateway
	res, err = newTestClient().Do(context.Background(), &Request{URL: server.URL, NoRetry: true})
	require.NoError(t, err)
	assert.Equal(t, 502, res.StatusCode)
	assert.EqualValues(t, 1, hits.Load())
}

func TestDo_HandsARedirectBackInsteadOfFollowingIt(t *testing.T) {
	var followed atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal" {
			followed.Store(true)
			return
		}
		http.Redirect(w, r, "/internal", http.StatusFound)
	}))
	defer server.Close()

	res, err := newTestClient().Do(context.Background(), &Request{URL: server.URL + "/start"})

	require.NoError(t, err)
	assert.Equal(t, 302, res.StatusCode)
	assert.Equal(t, "/internal", res.Header.Get("Location"))
	assert.False(t, followed.Load())
}

func TestDo_ResponseSizeCap(t *testing.T) {
	var bombHits atomic.Int32
	var bomb bytes.Buffer
	zipper := gzip.NewWriter(&bomb)
	_, _ = zipper.Write(bytes.Repeat([]byte("{},"), DefaultMaxResponseBytes))
	require.NoError(t, zipper.Close())

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bomb":
			bombHits.Add(1)
			w.Header().Set("Content-Encoding", "gzip")
			_, _ = w.Write(bomb.Bytes())
		case "/eleven-mb":
			_, _ = w.Write(bytes.Repeat([]byte("a"), 11*mb))
		case "/two-kb":
			_, _ = w.Write(bytes.Repeat([]byte("a"), 2048))
		case "/exactly-one-kb":
			_, _ = w.Write(bytes.Repeat([]byte("a"), 1024))
		}
	}))
	defer server.Close()
	client := newTestClient()
	ctx := context.Background()

	_, err := client.Do(ctx, &Request{URL: server.URL + "/bomb"})
	var tooLarge *ResponseTooLargeError
	require.ErrorAs(t, err, &tooLarge, "a gzip response that unzips past the cap is stopped")
	assert.Equal(t, "Response exceeded the 10 MB size limit", err.Error())
	assert.EqualValues(t, 1, bombHits.Load(), "and is not downloaded again")

	res, err := client.Do(ctx, &Request{URL: server.URL + "/eleven-mb", MaxResponseBytes: 20 * mb})
	require.NoError(t, err)
	assert.Len(t, res.Body, 11*mb)

	_, err = client.Do(ctx, &Request{URL: server.URL + "/two-kb", MaxResponseBytes: 1024})
	require.Error(t, err)
	assert.Equal(t, "Response exceeded the 1 KB size limit", err.Error())

	res, err = client.Do(ctx, &Request{URL: server.URL + "/exactly-one-kb", MaxResponseBytes: 1024})
	require.NoError(t, err)
	assert.Len(t, res.Body, 1024)
}

func TestDo_ErrorsNeverQuoteTheURL(t *testing.T) {
	client := newTestClient(WithRetries(0, nil))

	_, err := client.Do(context.Background(), &Request{Method: http.MethodPost, URL: "http://exa mple.com/hooks/s3cret"})
	require.Error(t, err)
	assert.True(t, strings.HasPrefix(err.Error(), "Invalid URL"), err.Error())
	assert.NotContains(t, err.Error(), "s3cret")

	_, err = client.Do(context.Background(), &Request{URL: "http://127.0.0.1:1/hooks/s3cret"})
	require.Error(t, err)
	assert.NotContains(t, err.Error(), "s3cret")
}

func TestDo_StopsRetryingWhenTheContextEnds(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	client := New(slog.New(slog.NewTextHandler(io.Discard, nil)), egress.Policy{AllowInternal: true}, WithRetries(3, func(int) time.Duration { return time.Minute }))

	_, err := client.Do(ctx, &Request{URL: server.URL})

	assert.ErrorIs(t, err, context.DeadlineExceeded)
}

func TestDo_RefusesInternalAddressUnderDefaultPolicy(t *testing.T) {
	hits := 0
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits++ }))
	defer server.Close()
	client := New(slog.New(slog.NewTextHandler(io.Discard, nil)), egress.Policy{}, WithRetries(0, nil))

	_, err := client.Do(context.Background(), &Request{URL: server.URL})

	assert.ErrorIs(t, err, egress.ErrBlocked)
	assert.Zero(t, hits)
}
