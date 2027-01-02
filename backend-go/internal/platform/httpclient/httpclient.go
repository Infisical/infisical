// Package httpclient is the HTTP client for requests Infisical makes to other services. It caps
// the response size, never follows redirects, and retries throttled and failed requests with
// backoff. Requests to URLs a user supplied go through the safehttp package, which adds the
// private-address checks on top of this client.
package httpclient

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"strconv"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	mb = 1024 * 1024

	DefaultMaxResponseBytes = 10 * mb
	DefaultRetries          = 3
)

// ResponseTooLargeError is returned when a response body, after decompression, passes the cap.
// The message reaches users ("Unable to validate connection: ..."), so it names the limit.
type ResponseTooLargeError struct {
	LimitBytes int64
}

func (e *ResponseTooLargeError) Error() string {
	limit := float64(e.LimitBytes)
	if e.LimitBytes >= mb {
		return "Response exceeded the " + strconv.FormatFloat(limit/mb, 'f', -1, 64) + " MB size limit"
	}
	return "Response exceeded the " + strconv.FormatFloat(limit/1024, 'f', -1, 64) + " KB size limit"
}

// Request is one outbound call. The body is a byte slice so a retry can send it again.
type Request struct {
	Method string
	URL    string
	Header http.Header
	Body   []byte
	// MaxResponseBytes overrides the client's cap for this request when positive.
	MaxResponseBytes int64
	// NoRetry sends the request once, for callers with their own deadline.
	NoRetry bool
}

// Response is a fully read response. Any status code is a response, not an error: the caller
// decides what a 404 means.
type Response struct {
	StatusCode int
	Header     http.Header
	Body       []byte
}

type Client struct {
	logger           *slog.Logger
	http             *http.Client
	maxResponseBytes int64
	retries          int
	retryDelay       func(retryNumber int) time.Duration
}

type Option func(*Client)

// WithTransport sets the round tripper, for a custom dialer, TLS configuration or a test server.
func WithTransport(transport http.RoundTripper) Option {
	return func(c *Client) { c.http.Transport = transport }
}

func WithMaxResponseBytes(limit int64) Option {
	return func(c *Client) { c.maxResponseBytes = limit }
}

// WithRetries sets how many times a failed request is sent again and how long to wait before each.
func WithRetries(retries int, delay func(retryNumber int) time.Duration) Option {
	return func(c *Client) {
		c.retries = retries
		if delay != nil {
			c.retryDelay = delay
		}
	}
}

func New(logger *slog.Logger, opts ...Option) *Client {
	c := &Client{
		logger: logger,
		http: &http.Client{
			// A redirect is handed back to the caller, who must validate the new URL before following it.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		maxResponseBytes: DefaultMaxResponseBytes,
		retries:          DefaultRetries,
		retryDelay:       exponentialDelay,
	}
	for _, opt := range opts {
		opt(c)
	}
	return c
}

// exponentialDelay doubles from 200ms and adds up to 20% jitter so retries from many callers spread out.
func exponentialDelay(retryNumber int) time.Duration {
	base := time.Duration(1<<retryNumber) * 100 * time.Millisecond
	return base + time.Duration(rand.Float64()*0.2*float64(base))
}

// IsRetryable reports whether sending the request again could succeed: the service throttled it
// (429), failed (5xx), or the connection broke. A response over the size cap is never retried,
// because every attempt would download it again.
func IsRetryable(statusCode int, err error) bool {
	var tooLarge *ResponseTooLargeError
	if errors.As(err, &tooLarge) || errors.Is(err, context.Canceled) {
		return false
	}
	if err != nil {
		return true
	}
	return statusCode == http.StatusTooManyRequests || statusCode >= 500
}

// Do sends the request, retrying per IsRetryable. When the retries run out it returns the last
// response or error as is.
func (c *Client) Do(ctx context.Context, req *Request) (*Response, error) {
	retries := c.retries
	if req.NoRetry {
		retries = 0
	}

	for retryNumber := 0; ; retryNumber++ {
		res, err := c.send(ctx, req)
		if retryNumber >= retries || !IsRetryable(statusOf(res), err) {
			return res, err
		}

		timer := time.NewTimer(c.retryDelay(retryNumber + 1))
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, fmt.Errorf("waiting to retry %s request: %w", req.Method, ctx.Err())
		case <-timer.C:
		}
	}
}

func statusOf(res *Response) int {
	if res == nil {
		return 0
	}
	return res.StatusCode
}

func (c *Client) send(ctx context.Context, req *Request) (*Response, error) {
	method := req.Method
	if method == "" {
		method = http.MethodGet
	}
	httpReq, err := http.NewRequestWithContext(ctx, method, req.URL, bytes.NewReader(req.Body))
	if err != nil {
		// The url package quotes the whole URL in its error, and a URL path can carry a token
		// (webhook URLs), so only the reason is kept.
		var urlErr interface{ Unwrap() error }
		if errors.As(err, &urlErr) && urlErr.Unwrap() != nil {
			err = urlErr.Unwrap()
		}
		return nil, fmt.Errorf("Invalid URL: %w", err) //nolint:staticcheck // user-facing message, matches the TypeScript client
	}
	for name, values := range req.Header {
		httpReq.Header[name] = values
	}

	httpRes, err := c.http.Do(httpReq) //nolint:bodyclose // closed by the DeferErr below, which the linter does not follow
	if err != nil {
		return nil, redactURL(err)
	}
	defer errutil.DeferErr(ctx, httpRes.Body.Close, "closing outbound response body")

	limit := c.maxResponseBytes
	if req.MaxResponseBytes > 0 {
		limit = req.MaxResponseBytes
	}
	// Reading one byte past the cap tells a body of exactly the cap from a larger one.
	body, err := io.ReadAll(io.LimitReader(httpRes.Body, limit+1))
	if err != nil {
		return nil, fmt.Errorf("reading %s response body: %w", method, err)
	}
	if int64(len(body)) > limit {
		return nil, &ResponseTooLargeError{LimitBytes: limit}
	}

	c.logger.InfoContext(ctx, "Outbound HTTP response",
		slog.String("method", method),
		slog.String("origin", httpReq.URL.Scheme+"://"+httpReq.URL.Host),
		slog.Int("status", httpRes.StatusCode),
		slog.Int("responseSize", len(body)),
		slog.Bool("largePayload", len(body) > mb),
	)
	return &Response{StatusCode: httpRes.StatusCode, Header: httpRes.Header, Body: body}, nil
}

// redactURL drops the URL that net/http puts in its errors, keeping the operation and the cause.
func redactURL(err error) error {
	var urlErr interface {
		error
		Unwrap() error
	}
	if errors.As(err, &urlErr) && urlErr.Unwrap() != nil {
		return fmt.Errorf("outbound request failed: %w", urlErr.Unwrap())
	}
	return err
}
