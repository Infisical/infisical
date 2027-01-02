package safehttp

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"sync"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpclient"
)

// Request is one call to a URL a user supplied.
type Request struct {
	httpclient.Request
	CheckOptions

	// ForceDirectEgress ignores an ambient HTTP(S)_PROXY for this request even when the instance
	// setting is off, for callers whose requests never went through one.
	ForceDirectEgress bool
	// AddressFamily is 4 or 6 to connect over that family only.
	AddressFamily int
	// TLS replaces the default TLS settings (a private CA, a server name). A request that sets it
	// gets its own connection.
	TLS *tls.Config
}

// Client sends HTTP requests to user-supplied URLs: each URL is checked by the Guard, the
// connection goes only to the addresses that passed, and redirects are returned, never followed.
type Client struct {
	logger  *slog.Logger
	guard   *Guard
	direct  *http.Transport
	proxied *http.Transport

	// One transport per StreamRequest.MaxConnsPerHost, so callers with different caps never wait on
	// each other's connections. Callers pass constants, so the map stays a handful of entries.
	streamMu sync.Mutex
	streams  map[int]*http.Transport
}

func newTransport(proxy func(*http.Request) (*url.URL, error)) *http.Transport {
	return &http.Transport{
		Proxy:                 proxy,
		DialContext:           dialPinned,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          200,
		MaxIdleConnsPerHost:   6,
		IdleConnTimeout:       15 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: time.Second,
	}
}

func NewClient(logger *slog.Logger, guard *Guard) *Client {
	return &Client{
		logger:  logger,
		guard:   guard,
		direct:  newTransport(nil),
		proxied: newTransport(http.ProxyFromEnvironment),
		streams: map[int]*http.Transport{},
	}
}

func (c *Client) streamTransport(maxConnsPerHost int) *http.Transport {
	c.streamMu.Lock()
	defer c.streamMu.Unlock()
	if transport, ok := c.streams[maxConnsPerHost]; ok {
		return transport
	}
	transport := newTransport(nil)
	transport.MaxConnsPerHost = maxConnsPerHost
	// The caller caps the body it reads, so nothing may arrive compressed behind its back.
	transport.DisableCompression = true
	c.streams[maxConnsPerHost] = transport
	return transport
}

// Do checks the URL, then sends the request with the shared client's size cap and retries. Each
// retry reuses the addresses checked here.
func (c *Client) Do(ctx context.Context, req *Request) (*httpclient.Response, error) {
	pinned, err := c.guard.CheckURL(ctx, req.URL, req.CheckOptions)
	if err != nil {
		return nil, err
	}
	pinnedTo := "none"
	if pinned != nil {
		pinnedTo = pinned.String()
		ctx = withPin(ctx, pinned, req.AddressFamily)
	}
	c.logger.DebugContext(ctx, "safehttp: dispatching", slog.String("method", req.Method), slog.String("pinned", pinnedTo))

	// A proxy resolves the target itself, which would undo the pin.
	transport := c.proxied
	if c.guard.settings.ForceDirectEgress || req.ForceDirectEgress {
		transport = c.direct
	}
	if req.TLS != nil {
		transport = transport.Clone()
		transport.TLSClientConfig = req.TLS
		transport.DisableKeepAlives = true
		defer transport.CloseIdleConnections()
	}
	return httpclient.New(c.logger, httpclient.WithTransport(transport)).Do(ctx, &req.Request)
}

// TLSWithCA returns TLS settings that trust only the given PEM certificates.
func TLSWithCA(caPEM string) (*tls.Config, error) {
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM([]byte(caPEM)) {
		return nil, errors.New("no certificate found in CA PEM")
	}
	return &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}, nil
}

const defaultJWKSFetchTimeout = 30 * time.Second

// JWKS is the key set document; keys stay raw for the JWT library to parse.
type JWKS struct {
	Keys []json.RawMessage `json:"keys"`
}

// FetchJWKS downloads a key set from an issuer-supplied URL. It never uses a proxy and sends no
// User-Agent: some issuers' WAFs answer 403 to library user agents.
func (c *Client) FetchJWKS(ctx context.Context, jwksURI, caPEM string, timeout time.Duration) (*JWKS, error) {
	if timeout <= 0 {
		timeout = defaultJWKSFetchTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req := &Request{ForceDirectEgress: true}
	req.URL = jwksURI
	// An empty value stops net/http adding its default User-Agent.
	req.Header = http.Header{"User-Agent": {""}}
	if caPEM != "" {
		tlsConfig, err := TLSWithCA(caPEM)
		if err != nil {
			return nil, fmt.Errorf("reading JWKS CA certificate: %w", err)
		}
		req.TLS = tlsConfig
	}

	res, err := c.Do(ctx, req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, fmt.Errorf("fetching JWKS: unexpected status %d", res.StatusCode)
	}
	var keys JWKS
	if err := json.Unmarshal(res.Body, &keys); err != nil {
		return nil, fmt.Errorf("decoding JWKS: %w", err)
	}
	return &keys, nil
}

// ErrStreamConnectTimeout means the connection (and TLS handshake) did not complete in time.
var ErrStreamConnectTimeout = errors.New("Timed out connecting") //nolint:staticcheck // matches the TypeScript error message

type StreamRequest struct {
	Method string
	URL    string
	Header http.Header
	Body   []byte
	// ConnectTimeout runs from the start of the dial to the end of the TLS handshake. Waiting for a
	// free connection and reusing an open one do not count.
	ConnectTimeout time.Duration
	// AllowHTTP permits http://, for a private address the caller already checked.
	AllowHTTP bool
	// MaxConnsPerHost is the most connections to one host at once, shared by the requests that ask
	// for the same cap; zero is no cap. Set it to the caller's own cap on concurrent requests, so a
	// request never waits for another caller's long-running one to free a connection.
	MaxConnsPerHost int
	CheckOptions
}

// OpenStream sends one request and returns the response unread, so the caller can stream and cap
// the body; the caller closes it. No redirects, no retries, no proxy. Canceling ctx aborts the
// request and the body at any stage.
func (c *Client) OpenStream(ctx context.Context, req *StreamRequest) (*http.Response, error) {
	target, err := url.Parse(req.URL)
	if err != nil {
		return nil, errutil.BadRequest("Invalid URL")
	}
	if allowed := target.Scheme == "https" || (req.AllowHTTP && target.Scheme == "http"); !allowed {
		return nil, errutil.BadRequest("Only https:// URLs can be reached.")
	}
	pinned, err := c.guard.CheckURL(ctx, req.URL, req.CheckOptions)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if pinned != nil {
		ctx = withPin(ctx, pinned, 0)
	}

	ctx, cancel := context.WithCancelCause(ctx)
	var (
		mu    sync.Mutex
		timer *time.Timer
	)
	stopTimer := func() {
		mu.Lock()
		defer mu.Unlock()
		if timer != nil {
			timer.Stop()
		}
	}
	trace := &httptrace.ClientTrace{
		ConnectStart: func(string, string) {
			mu.Lock()
			defer mu.Unlock()
			if timer == nil && req.ConnectTimeout > 0 {
				timer = time.AfterFunc(req.ConnectTimeout, func() { cancel(ErrStreamConnectTimeout) })
			}
		},
		GotConn: func(httptrace.GotConnInfo) { stopTimer() },
	}

	httpReq, err := http.NewRequestWithContext(httptrace.WithClientTrace(ctx, trace), req.Method, req.URL, bodyReader(req.Body))
	if err != nil {
		cancel(nil)
		return nil, errutil.BadRequest("Invalid URL")
	}
	for name, values := range req.Header {
		httpReq.Header[name] = values
	}

	res, err := c.streamTransport(req.MaxConnsPerHost).RoundTrip(httpReq)
	stopTimer()
	if err != nil {
		if cause := context.Cause(ctx); errors.Is(cause, ErrStreamConnectTimeout) {
			err = ErrStreamConnectTimeout
		}
		cancel(nil)
		return nil, err
	}
	res.Body = &cancelOnClose{ReadCloser: res.Body, cancel: func() { cancel(nil) }}
	return res, nil
}
