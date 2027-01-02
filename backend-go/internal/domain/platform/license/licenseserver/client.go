package licenseserver

import (
	"bytes"
	"context"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/infisical/api/internal/platform/egress"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const (
	serviceTokenIssuer   = "infisical-cloud"
	serviceTokenAudience = "infisical-license-server"
	serviceTokenSubject  = "infisical-cloud"
	serviceTokenTTL      = 2 * time.Minute

	orgDeletedTimeout = 30 * time.Second
	// Entitlements are read on the request path whenever no plan is cached.
	entitlementsTimeout = 5 * time.Second
	defaultTimeout      = 60 * time.Second

	maxResponseBytes = 10 << 20
)

// Config is what the client needs from the environment.
type Config struct {
	// ServerURL is LICENSE_SERVER_URL.
	ServerURL string
	// ServiceKey is LICENSE_SERVER_V2_SERVICE_KEY, the RSA key Infisical Cloud signs its tokens with.
	ServiceKey string
	// LicenseKey is the self-hosted online LICENSE_KEY.
	LicenseKey string
	Region     string
	// IsOffline keeps the client dormant: an offline license never reaches the License Server.
	IsOffline     bool
	IsDevelopment bool
	// Egress decides whether the License Server may sit on an internal address.
	Egress egress.Policy
	// InstanceOrgID returns the instance's oldest root org, which a self-hosted license locks to.
	InstanceOrgID func(ctx context.Context) (string, error)
}

type tokenSource interface {
	Token(ctx context.Context) (string, error)
}

// tokenInvalidator is a token source whose token can be dropped after the server refuses it.
type tokenInvalidator interface {
	Invalidate()
}

type connection struct {
	serverURL    string
	auth         tokenSource
	isSelfHosted bool
	reportsUsage bool
	region       string
}

// Client talks to the License Server. A client without a connection answers "not configured" to
// reads and refuses billing calls.
type Client struct {
	logger     *slog.Logger
	httpClient *http.Client
	conn       *connection
}

func New(logger *slog.Logger, cfg Config) *Client {
	httpClient := cfg.Egress.HTTPClient(defaultTimeout)
	// A redirect is never followed: the token must not travel to another host.
	httpClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	client := &Client{logger: logger, httpClient: httpClient}
	if !cfg.IsOffline {
		client.conn = connect(logger, httpClient, cfg)
	}
	return client
}

func connect(logger *slog.Logger, httpClient *http.Client, cfg Config) *connection {
	if cfg.ServerURL == "" {
		logger.Warn("license-client: LICENSE_SERVER_URL is not set; serving feature fallbacks")
		return nil
	}
	if cfg.LicenseKey != "" {
		return &connection{
			serverURL: cfg.ServerURL,
			auth: &selfHostedTokenProvider{
				logger: logger, httpClient: httpClient, serverURL: cfg.ServerURL, licenseKey: cfg.LicenseKey,
				instanceOrgID: cfg.InstanceOrgID, now: time.Now,
			},
			isSelfHosted: true,
			reportsUsage: allowsUsageReports(logger, cfg),
			region:       cfg.Region,
		}
	}

	scheme := urlScheme(cfg.ServerURL)
	if scheme != "http" && scheme != "https" {
		logger.Warn("license-client: LICENSE_SERVER_URL must be a valid http(s) URL; serving feature fallbacks")
		return nil
	}
	if cfg.ServiceKey == "" {
		logger.Warn("license-client: LICENSE_SERVER_V2_SERVICE_KEY is not set; serving feature fallbacks")
		return nil
	}
	return &connection{
		serverURL:    cfg.ServerURL,
		auth:         &serviceTokenSigner{pem: strings.ReplaceAll(cfg.ServiceKey, `\n`, "\n")},
		reportsUsage: allowsUsageReports(logger, cfg),
		region:       cfg.Region,
	}
}

// Usage carries billing data, so it only leaves over https (any URL in development).
func allowsUsageReports(logger *slog.Logger, cfg Config) bool {
	scheme := urlScheme(cfg.ServerURL)
	if scheme == "https" || (scheme != "" && cfg.IsDevelopment) {
		return true
	}
	logger.Warn("license-client: LICENSE_SERVER_URL is not a valid https URL; usage reporting disabled")
	return false
}

func urlScheme(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return parsed.Scheme
}

// serviceTokenSigner mints the short-lived token Infisical Cloud authenticates with.
type serviceTokenSigner struct {
	pem string
	key *rsa.PrivateKey
}

func (s *serviceTokenSigner) Token(context.Context) (string, error) {
	if s.key == nil {
		key, err := jwt.ParseRSAPrivateKeyFromPEM([]byte(s.pem))
		if err != nil {
			return "", fmt.Errorf("licenseserver: LICENSE_SERVER_V2_SERVICE_KEY is not an RSA private key: %w", err)
		}
		s.key = key
	}
	now := time.Now()
	return jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.RegisteredClaims{
		Issuer:    serviceTokenIssuer,
		Audience:  jwt.ClaimStrings{serviceTokenAudience},
		Subject:   serviceTokenSubject,
		IssuedAt:  jwt.NewNumericDate(now),
		ExpiresAt: jwt.NewNumericDate(now.Add(serviceTokenTTL)),
	}).SignedString(s.key)
}

// RenewInstanceToken drops a self-hosted instance's token so the next call exchanges the license key again.
func (c *Client) RenewInstanceToken() {
	if c.conn == nil {
		return
	}
	if auth, ok := c.conn.auth.(tokenInvalidator); ok {
		auth.Invalidate()
	}
}

func (c *Client) IsEnabled() bool { return c.conn != nil }

func (c *Client) CanReportUsage() bool { return c.conn != nil && c.conn.reportsUsage }

// IsSelfHosted reports a connection authenticated with a license key rather than as Infisical Cloud.
func (c *Client) IsSelfHosted() bool { return c.conn != nil && c.conn.isSelfHosted }

// Region is the cloud region sent with purchases; empty when unset.
func (c *Client) Region() string {
	if c.conn == nil {
		return ""
	}
	return c.conn.region
}

// GetEntitlements returns nil when the License Server is not configured or did not give a usable answer.
func (c *Client) GetEntitlements(ctx context.Context, org EntitlementOrg) *Entitlements {
	if c.conn == nil {
		return nil
	}
	entitlements, err := c.getEntitlements(ctx, org)
	if err != nil {
		c.logger.ErrorContext(ctx, fmt.Sprintf("license-client: failed to resolve entitlements [orgId=%s]", org.ID), "error", err)
		return nil
	}
	return entitlements
}

func (c *Client) getEntitlements(ctx context.Context, org EntitlementOrg) (*Entitlements, error) {
	path := "/v1/entitlements"
	query := url.Values{}
	if !c.conn.isSelfHosted {
		path = orgScoped(org.ID, "/entitlements")
		setIfPresent(query, "org_name", org.Name)
		setIfPresent(query, "org_slug", org.Slug)
	}
	setIfPresent(query, "region", c.conn.region)

	res, err := c.send(ctx, request{method: http.MethodGet, path: path, query: query, timeout: entitlementsTimeout})
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if err := responseError(c.logger, res); err != nil {
		return nil, err
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxResponseBytes))
	if err != nil {
		return nil, err
	}
	return ParseEntitlements(raw)
}

// OrgDeletedResult is what closing a deleted org's licenses did.
type OrgDeletedResult struct {
	LicensesClosed          int      `json:"licensesClosed"`
	CanceledSubscriptionIDs []string `json:"canceledSubscriptionIds"`
	CommitmentForfeited     bool     `json:"commitmentForfeited"`
}

// DeleteOrganization closes the org's licenses and subscriptions. It is idempotent.
func (c *Client) DeleteOrganization(ctx context.Context, orgID string) (*OrgDeletedResult, error) {
	raw, _, err := c.Billing(ctx, BillingRequest{Method: http.MethodDelete, OrgID: orgID, Timeout: orgDeletedTimeout})
	if err != nil {
		return nil, err
	}
	var result OrgDeletedResult
	if err := json.Unmarshal(raw, &result); err != nil {
		return nil, fmt.Errorf("licenseserver.DeleteOrganization: %w", err)
	}
	return &result, nil
}

// BillingRequest is one call to an org's billing endpoints on the License Server.
type BillingRequest struct {
	Method string
	OrgID  string
	// Suffix is the path below /v1/organizations/{orgId}, starting with "/" (empty for the org itself).
	Suffix string
	// Body is JSON-encoded when set.
	Body    any
	Timeout time.Duration
	// AcceptStatus lists non-2xx statuses returned to the caller instead of becoming an error.
	AcceptStatus []int
}

// Billing sends a billing request and returns the raw JSON answer with its status. Billing exists
// only for Infisical Cloud: it fails when the License Server is not configured or the instance is
// self-hosted.
func (c *Client) Billing(ctx context.Context, req BillingRequest) (json.RawMessage, int, error) {
	if c.conn == nil {
		return nil, 0, errors.New("license-client: the License Server is not configured")
	}
	if c.conn.isSelfHosted {
		return nil, 0, errors.New("license-client: billing isn't available for self-hosted licenses")
	}
	return c.roundTrip(ctx, request{
		method: req.Method, path: orgScoped(req.OrgID, req.Suffix), body: req.Body, timeout: req.Timeout,
	}, req.AcceptStatus)
}

// Catalog reads the product catalog, which a self-hosted license can read too. It returns nil
// when the License Server is not configured.
func (c *Client) Catalog(ctx context.Context, orgID string) (json.RawMessage, error) {
	return c.readForInstance(ctx, orgID, "/products")
}

// Subscription reads the subscription, which a self-hosted license can read too. It returns nil
// when the License Server is not configured or the org has none.
func (c *Client) Subscription(ctx context.Context, orgID string) (json.RawMessage, error) {
	return c.readForInstance(ctx, orgID, "/subscription", http.StatusNotFound)
}

func (c *Client) readForInstance(ctx context.Context, orgID, resource string, acceptStatus ...int) (json.RawMessage, error) {
	if c.conn == nil {
		return nil, nil
	}
	path := orgScoped(orgID, resource)
	if c.conn.isSelfHosted {
		path = "/v1" + resource
	}
	raw, status, err := c.roundTrip(ctx, request{method: http.MethodGet, path: path}, acceptStatus)
	if err != nil || status == http.StatusNotFound {
		return nil, err
	}
	return raw, nil
}

func (c *Client) roundTrip(ctx context.Context, req request, acceptStatus []int) (json.RawMessage, int, error) {
	res, err := c.send(ctx, req)
	if err != nil {
		return nil, 0, err
	}
	defer res.Body.Close()
	accepted := false
	for _, status := range acceptStatus {
		accepted = accepted || res.StatusCode == status
	}
	if !accepted {
		if err := responseError(c.logger, res); err != nil {
			return nil, res.StatusCode, err
		}
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxResponseBytes))
	if err != nil {
		return nil, res.StatusCode, fmt.Errorf("licenseserver: reading response: %w", err)
	}
	return raw, res.StatusCode, nil
}

type request struct {
	method  string
	path    string
	query   url.Values
	body    any
	timeout time.Duration
}

// send retries once with a fresh token when the server refuses a self-hosted instance's token.
func (c *Client) send(ctx context.Context, req request) (*http.Response, error) {
	res, err := c.attempt(ctx, req)
	if err != nil || res.StatusCode != http.StatusUnauthorized {
		return res, err
	}
	auth, canRenew := c.conn.auth.(tokenInvalidator)
	if !canRenew {
		return res, nil
	}
	res.Body.Close()
	auth.Invalidate()
	return c.attempt(ctx, req)
}

func (c *Client) attempt(ctx context.Context, req request) (*http.Response, error) {
	target, err := resolveURL(c.conn.serverURL, req.path, req.query)
	if err != nil {
		return nil, err
	}
	var body io.Reader
	if req.body != nil {
		payload, err := json.Marshal(req.body)
		if err != nil {
			return nil, fmt.Errorf("licenseserver: encoding request: %w", err)
		}
		body = bytes.NewReader(payload)
	}
	cancel := func() {}
	if req.timeout > 0 {
		ctx, cancel = context.WithTimeout(ctx, req.timeout)
	}
	httpReq, err := http.NewRequestWithContext(ctx, req.method, target, body)
	if err != nil {
		cancel()
		return nil, err
	}
	token, err := c.conn.auth.Token(ctx)
	if err != nil {
		cancel()
		return nil, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	if req.body != nil {
		httpReq.Header.Set("Content-Type", "application/json")
	}
	res, err := c.httpClient.Do(httpReq)
	if err != nil {
		cancel()
		return nil, err
	}
	res.Body = cancelOnClose{ReadCloser: res.Body, cancel: cancel}
	return res, nil
}

// cancelOnClose releases the request's timeout once the caller has finished reading the body.
type cancelOnClose struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (c cancelOnClose) Close() error {
	defer c.cancel()
	return c.ReadCloser.Close()
}

func orgScoped(orgID, suffix string) string {
	return "/v1/organizations/" + url.PathEscape(orgID) + suffix
}

func resolveURL(serverURL, path string, query url.Values) (string, error) {
	base, err := url.Parse(serverURL)
	if err != nil {
		return "", fmt.Errorf("licenseserver: LICENSE_SERVER_URL is not a URL: %w", err)
	}
	reference, err := url.Parse(path)
	if err != nil {
		return "", fmt.Errorf("licenseserver: bad path %q: %w", path, err)
	}
	target := base.ResolveReference(reference)
	target.RawQuery = query.Encode()
	return target.String(), nil
}

func setIfPresent(query url.Values, key, value string) {
	if value != "" {
		query.Set(key, value)
	}
}
