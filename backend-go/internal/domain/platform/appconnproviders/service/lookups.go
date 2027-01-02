package service

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

// Connector loads a connection as an actor, decrypted. Access implements it.
type Connector interface {
	Connect(ctx context.Context, actor *auth.Identity, allowed []models.App, connectionID uuid.UUID) (*models.Revealed, error)
	SaveRefreshedCredentials(ctx context.Context, connectionID uuid.UUID, credentials any, ifCurrentHash string) error
}

// Settings are the instance settings provider requests need.
type Settings struct {
	HerokuOAuthClientSecret string
}

type LookupsDeps struct {
	Connector Connector
	Plan      Plan
	// HTTP is built from the app connection egress policy, so a host a user configured cannot reach
	// an internal address.
	HTTP *http.Client
	// Dial is the same policy's dialer, for providers that do not speak HTTP (LDAP).
	Dial     func(ctx context.Context, network, address string) (net.Conn, error)
	Cache    Cache
	Settings Settings
}

// Lookups answers what a provider's routes look up as the actor (its projects, apps, zones, ...).
// Each provider has one file in this package with its lookup methods and the requests they send.
type Lookups struct {
	logger *slog.Logger
	deps   *LookupsDeps
}

func NewLookups(_ context.Context, logger *slog.Logger, deps *LookupsDeps) *Lookups {
	return &Lookups{logger: logger, deps: deps}
}

// connect loads the connection and decodes its credentials into credentials.
func (l *Lookups) connect(ctx context.Context, actor *auth.Identity, app models.App, connectionID uuid.UUID, credentials any) (*models.Revealed, error) {
	connection, err := l.deps.Connector.Connect(ctx, actor, []models.App{app}, connectionID)
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(connection.Credentials, credentials); err != nil {
		return nil, errutil.InternalServer("Failed to read app connection credentials").
			WithErrf("appconnproviders.connect(app=%s, id=%s): %w", app, connectionID, err)
	}
	return connection, nil
}

// connectDirect is connect for providers whose requests cannot be tunneled yet: a connection routed
// through a gateway or gateway pool is refused instead of being sent straight to the host.
// TODO(port): gateway. Tunnel these requests once the gateway unit exposes its dialer.
func (l *Lookups) connectDirect(ctx context.Context, actor *auth.Identity, app models.App, connectionID uuid.UUID, credentials any) (*models.Revealed, error) {
	connection, err := l.connect(ctx, actor, app, connectionID, credentials)
	if err != nil {
		return nil, err
	}
	if connection.UsesGateway() {
		return nil, errutil.NotImplemented("%s connections routed through a Gateway are not supported yet", app.Name())
	}
	return connection, nil
}

// statusError is a response outside 2xx. Its text is the message axios gives the same response,
// which several TS error messages embed.
type statusError struct {
	Status int
	Body   []byte
}

func (e *statusError) Error() string {
	return fmt.Sprintf("Request failed with status code %d", e.Status)
}

type httpCall struct {
	Method  string // GET when empty
	URL     string
	Headers map[string]string
	Body    any // JSON-encoded when set
	// Form is sent URL-encoded instead of a JSON body.
	Form url.Values
	// Timeout replaces the default request timeout for a call that needs its own client.
	Timeout time.Duration
	// TLS overrides certificate verification for a host whose credentials carry their own CA or
	// opt out of verification. Nil uses the system roots.
	TLS *tls.Config
}

// doJSON sends the call and decodes a 2xx JSON body into out (skipped when out is nil). A *[]byte
// out receives the body undecoded, for providers that answer in XML.
func (l *Lookups) doJSON(ctx context.Context, call httpCall, out any) error {
	method := call.Method
	if method == "" {
		method = http.MethodGet
	}
	var body io.Reader
	if call.Body != nil {
		encoded, err := json.Marshal(call.Body)
		if err != nil {
			return fmt.Errorf("encoding request body: %w", err)
		}
		body = bytes.NewReader(encoded)
	}
	if call.Form != nil {
		body = strings.NewReader(call.Form.Encode())
	}
	req, err := http.NewRequestWithContext(ctx, method, call.URL, body)
	if err != nil {
		return fmt.Errorf("building request: %w", err)
	}
	req.Header.Set("Accept", "application/json, text/plain, */*")
	if call.Body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if call.Form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	for name, value := range call.Headers {
		req.Header.Set(name, value)
	}
	client := *l.deps.HTTP
	if call.Timeout > 0 {
		client.Timeout = call.Timeout
	}
	if call.TLS != nil {
		if l.deps.Dial == nil {
			return errors.New("missing app connection egress dialer")
		}
		client.Transport = &http.Transport{DialContext: l.deps.Dial, TLSClientConfig: call.TLS}
		defer client.CloseIdleConnections()
	}
	return sendWith(&client, req, out)
}

// customTLS builds the verification settings for a host configured with its own CA certificate or
// with verification turned off. It returns nil when the defaults apply.
func customTLS(caCertificate string, rejectUnauthorized *bool) (*tls.Config, error) {
	skipVerify := rejectUnauthorized != nil && !*rejectUnauthorized
	if caCertificate == "" && !skipVerify {
		return nil, nil
	}
	config := &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: skipVerify} //nolint:gosec // the connection's owner turned verification off
	if caCertificate != "" {
		roots := x509.NewCertPool()
		if !roots.AppendCertsFromPEM([]byte(caCertificate)) {
			return nil, errutil.BadRequest("Invalid SSL certificate")
		}
		config.RootCAs = roots
	}
	return config, nil
}

// send runs a request and decodes a 2xx JSON body into out (skipped when out is nil).
func (l *Lookups) send(req *http.Request, out any) error {
	return sendWith(l.deps.HTTP, req, out)
}

func sendWith(client *http.Client, req *http.Request, out any) error {
	if req.URL.User != nil {
		return errors.New("egress: URLs with user credentials (e.g., user:pass@) are not allowed")
	}
	requestClient := *client
	requestClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := requestClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close() //nolint:errcheck // nothing to do about a failed close of a read body
	raw, err := io.ReadAll(io.LimitReader(res.Body, egress.DefaultMaxResponseBytes+1))
	if err != nil {
		return fmt.Errorf("reading response: %w", err)
	}
	if int64(len(raw)) > egress.DefaultMaxResponseBytes {
		return egress.ErrResponseTooLarge
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return &statusError{Status: res.StatusCode, Body: raw}
	}
	if text, wantsText := out.(*[]byte); wantsText {
		*text = raw
		return nil
	}
	if out == nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("decoding response: %w", err)
	}
	return nil
}

// upstreamFailure is an unexpected provider error the TS backend lets reach the client as a 500.
func upstreamFailure(provider string, err error) error {
	return errutil.InternalServer("Something went wrong").WithErrf("%s request failed: %w", provider, err)
}

func bearer(token string) map[string]string {
	return map[string]string{"Authorization": "Bearer " + token}
}

func basic(username, password string) map[string]string {
	return map[string]string{"Authorization": "Basic " + base64.StdEncoding.EncodeToString([]byte(username+":"+password))}
}

// requestMessage is the text the TS messages embed for a failed request (an Error's message).
func requestMessage(err error) string {
	if err == nil {
		return "Unknown error"
	}
	return err.Error()
}

// responseStatus returns the status of a non-2xx response, 0 when the request never got one.
func responseStatus(err error) int {
	var failed *statusError
	if errors.As(err, &failed) {
		return failed.Status
	}
	return 0
}

func isRequestRefusal(err error) bool {
	var refusal *errutil.Error
	return errors.As(err, &refusal) && refusal.Status == http.StatusBadRequest
}

// withQuery appends the non-empty parameters to rawURL.
func withQuery(rawURL string, params url.Values) string {
	if len(params) == 0 {
		return rawURL
	}
	separator := "?"
	if strings.Contains(rawURL, "?") {
		separator = "&"
	}
	return rawURL + separator + params.Encode()
}

func trimTrailingSlash(rawURL string) string { return strings.TrimRight(rawURL, "/") }

// upstream is upstreamFailure, except that a host the egress policy refuses answers with the
// message the TS backend sends for it.
func (l *Lookups) upstream(provider string, err error) error {
	if errors.Is(err, egress.ErrBlocked) {
		return errutil.BadRequest("Local IPs not allowed as URL")
	}
	return upstreamFailure(provider, err)
}

// postForm sends a form-encoded POST and decodes a 2xx JSON body into out.
func (l *Lookups) postForm(ctx context.Context, target string, form url.Values, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, strings.NewReader(form.Encode()))
	if err != nil {
		return fmt.Errorf("building request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	return l.send(req, out)
}
