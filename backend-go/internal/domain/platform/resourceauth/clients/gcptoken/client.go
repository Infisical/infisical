// Package gcptoken verifies the Google-signed token a resource presents: a
// Compute Engine ID token or a JWT signed by a service account's own key
// (clients/gcp and lib/credential-checks/gcp).
package gcptoken

import (
	"context"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
)

const (
	googleCertsURL          = "https://www.googleapis.com/oauth2/v1/certs"
	serviceAccountCertsURL  = "https://www.googleapis.com/service_accounts/v1/metadata/x509/"
	googleIssuer            = "https://accounts.google.com"
	clockSkew               = 5 * time.Minute
	maxIDTokenLifetime      = 24 * time.Hour
	maxIamTokenLifetime     = 12 * time.Hour
	requestTimeout          = 30 * time.Second
	maxCertsResponseBytes   = 256 * 1024
	tokenRejectedMessage    = "Access denied: the GCP token was rejected. Its signature did not verify against Google's signing keys, it has expired, or its service account identifier is not one Google issues."
	googleUnreachedMessage  = "Access denied: the GCP token could not be checked because Google's signing key endpoint could not be reached. Retry shortly."
	missingEmailMessage     = "Access denied: the GCP identity token carries no service account email. Request it with format=full rather than format=standard."
	malformedTokenMessage   = "Access denied: the GCP token could not be parsed as a JWT."
	audienceRejectedMessage = "Access denied: the GCP token was issued for a different audience. Request it with this gateway's ID (%s) as the audience."
)

// A sanity check on `sub` before the certificate fetch, so it covers every Google SA domain.
var serviceAccountEmailPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*@[a-z0-9][a-z0-9.-]*\.gserviceaccount\.com$`)

// errTokenRejected marks a token Google's keys do not vouch for, as opposed
// to a failure to reach Google.
var errTokenRejected = errors.New("gcp token rejected")

// HTTPDoer is the part of *http.Client the client uses.
type HTTPDoer interface {
	Do(req *http.Request) (*http.Response, error)
}

type Client struct {
	logger *slog.Logger
	http   HTTPDoer
	now    func() time.Time

	mu             sync.Mutex
	googleCerts    map[string]string
	googleCertsExp time.Time
}

func New(logger *slog.Logger, httpClient HTTPDoer) *Client {
	return &Client{logger: logger, http: httpClient, now: time.Now}
}

// Verify checks a GCE ID token or an IAM-signed JWT whose audience must be
// the resource id, and returns the identity it proves. Every failure is a
// login refusal.
func (c *Client) Verify(ctx context.Context, authType models.GcpAuthType, token, audience string, lc models.LoginContext) (models.GcpCaller, error) {
	// A token that does not even parse is the caller's mistake, not a verification outcome.
	claims := jwt.MapClaims{}
	if _, _, err := jwt.NewParser().ParseUnverified(token, claims); err != nil {
		return models.GcpCaller{}, models.RefuseLogin(models.ReasonGcpMalformedToken, malformedTokenMessage, lc, nil)
	}
	// A metadata token requested with format=standard carries no email, so there is no service account to match.
	// Reading an unverified claim only decides which refusal to report; the signature is still checked below.
	if email, ok := claims["email"].(string); authType == models.GcpAuthGce && (!ok || email == "") {
		return models.GcpCaller{}, models.RefuseLogin(models.ReasonGcpMissingEmailClaim, missingEmailMessage, lc, nil)
	}
	// Checked here so a wrong audience is told apart from a bad signature or an expired token. An attacker gains
	// nothing by putting the right audience on a forged token.
	if !audienceMatches(claims["aud"], audience) {
		return models.GcpCaller{}, models.RefuseLogin(models.ReasonGcpTokenAudienceRejected, fmt.Sprintf(audienceRejectedMessage, audience), lc, nil)
	}

	var caller models.GcpCaller
	var err error
	if authType == models.GcpAuthGce {
		caller, err = c.verifyIDToken(ctx, token, audience)
	} else {
		caller, err = c.verifyIamToken(ctx, token, audience)
	}
	if err != nil {
		// The token itself is never logged.
		c.logger.ErrorContext(ctx, "Resource GCP Auth Login: token verification failed",
			slog.String("resourceId", lc.ResourceID), slog.Bool("tokenRejected", errors.Is(err, errTokenRejected)))
		if errors.Is(err, errTokenRejected) {
			return models.GcpCaller{}, models.RefuseLogin(models.ReasonGcpTokenRejected, tokenRejectedMessage, lc, nil)
		}
		return models.GcpCaller{}, models.RefuseLogin(models.ReasonGcpTokenVerificationFailed, googleUnreachedMessage, lc, nil)
	}

	if authType == models.GcpAuthIam {
		if problem := iamTokenLifetimeProblem(claims, c.now()); problem != "" {
			return models.GcpCaller{}, models.RefuseLogin(models.ReasonGcpTokenLifetimeRejected,
				fmt.Sprintf("Access denied: the signed GCP service account token %s. It must carry an expiry no more than 12 hours ahead.", problem), lc, nil)
		}
	}
	return caller, nil
}

func audienceMatches(claim any, audience string) bool {
	switch aud := claim.(type) {
	case string:
		return aud == audience
	case []any:
		return slices.Contains(aud, any(audience))
	}
	return false
}

// iamTokenLifetimeProblem guards against a signJwt payload with no `exp`,
// which would make the proof replayable forever.
func iamTokenLifetimeProblem(claims jwt.MapClaims, now time.Time) string {
	exp, hasExp := claims["exp"].(float64)
	if !hasExp {
		exp = 0
	}
	nowSeconds := float64(now.Unix())
	switch {
	case exp == 0:
		return "carries no expiry"
	case exp <= nowSeconds:
		return "has already expired"
	case exp-nowSeconds > maxIamTokenLifetime.Seconds():
		return "expires more than 12 hours from now"
	}
	return ""
}

func (c *Client) verifyIDToken(ctx context.Context, token, audience string) (models.GcpCaller, error) {
	certs, err := c.federatedSignonCerts(ctx)
	if err != nil {
		return models.GcpCaller{}, err
	}
	var claims struct {
		jwt.RegisteredClaims
		Email  string `json:"email"`
		Google *struct {
			ComputeEngine *struct {
				ProjectID string `json:"project_id"`
				Zone      string `json:"zone"`
			} `json:"compute_engine"`
		} `json:"google"`
	}
	now := c.now()
	_, err = jwt.NewParser(
		jwt.WithValidMethods([]string{"RS256"}), jwt.WithAudience(audience), jwt.WithIssuer(googleIssuer),
		jwt.WithIssuedAt(), jwt.WithExpirationRequired(), jwt.WithLeeway(clockSkew), jwt.WithTimeFunc(func() time.Time { return now }),
	).ParseWithClaims(token, &claims, keyFromCerts(certs))
	if err != nil || claims.IssuedAt == nil || claims.ExpiresAt.After(now.Add(maxIDTokenLifetime+clockSkew)) || claims.Email == "" {
		return models.GcpCaller{}, errTokenRejected
	}
	caller := models.GcpCaller{Email: claims.Email}
	if claims.Google != nil && claims.Google.ComputeEngine != nil {
		caller.HasComputeEngine = true
		caller.ProjectID = claims.Google.ComputeEngine.ProjectID
		caller.Zone = claims.Google.ComputeEngine.Zone
	}
	return caller, nil
}

func (c *Client) verifyIamToken(ctx context.Context, token, audience string) (models.GcpCaller, error) {
	unverified := jwt.MapClaims{}
	parsed, _, err := jwt.NewParser().ParseUnverified(token, unverified)
	if err != nil {
		return models.GcpCaller{}, errTokenRejected
	}
	kid := stringField(parsed.Header, "kid")
	sub := stringField(unverified, "sub")
	if kid == "" || !serviceAccountEmailPattern.MatchString(sub) {
		return models.GcpCaller{}, errTokenRejected
	}

	certs, _, err := c.fetchCerts(ctx, serviceAccountCertsURL+url.PathEscape(sub))
	if err != nil {
		return models.GcpCaller{}, err
	}
	if _, ok := certs[kid]; !ok {
		return models.GcpCaller{}, errTokenRejected
	}
	now := c.now()
	_, err = jwt.NewParser(jwt.WithValidMethods([]string{"RS256"}), jwt.WithTimeFunc(func() time.Time { return now })).
		ParseWithClaims(token, jwt.MapClaims{}, keyFromCerts(certs))
	if err != nil {
		return models.GcpCaller{}, errTokenRejected
	}
	if stringField(unverified, "aud") != audience {
		return models.GcpCaller{}, errTokenRejected
	}
	return models.GcpCaller{Email: sub}, nil
}

func keyFromCerts(certs map[string]string) jwt.Keyfunc {
	return func(token *jwt.Token) (any, error) {
		kid := stringField(token.Header, "kid")
		certPEM, ok := certs[kid]
		if !ok {
			return nil, errors.New("no certificate for the token's key id")
		}
		return rsaKeyFromCertificate(certPEM)
	}
}

func rsaKeyFromCertificate(certPEM string) (*rsa.PublicKey, error) {
	block, _ := pem.Decode([]byte(certPEM))
	if block == nil {
		return nil, errors.New("signing certificate is not PEM")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("parse signing certificate: %w", err)
	}
	key, ok := cert.PublicKey.(*rsa.PublicKey)
	if !ok {
		return nil, errors.New("signing certificate does not hold an RSA key")
	}
	return key, nil
}

// federatedSignonCerts returns Google's ID token signing certificates, cached
// for as long as the response's Cache-Control allows.
func (c *Client) federatedSignonCerts(ctx context.Context) (map[string]string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.googleCerts != nil && c.now().Before(c.googleCertsExp) {
		return c.googleCerts, nil
	}
	certs, maxAge, err := c.fetchCerts(ctx, googleCertsURL)
	if err != nil {
		return nil, err
	}
	c.googleCerts, c.googleCertsExp = certs, c.now().Add(maxAge)
	return certs, nil
}

func (c *Client) fetchCerts(ctx context.Context, certsURL string) (certs map[string]string, maxAge time.Duration, err error) {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, certsURL, http.NoBody)
	if err != nil {
		return nil, 0, fmt.Errorf("build certificate request: %w", err)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, 0, fmt.Errorf("fetch signing certificates: %w", err)
	}
	defer func() {
		if closeErr := res.Body.Close(); closeErr != nil {
			c.logger.WarnContext(ctx, "failed to close signing certificates response body", slog.Any("error", closeErr))
		}
	}()
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxCertsResponseBytes))
	if err != nil {
		return nil, 0, fmt.Errorf("read signing certificates: %w", err)
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return nil, 0, fmt.Errorf("signing certificate endpoint answered %d", res.StatusCode)
	}
	if err := json.Unmarshal(raw, &certs); err != nil {
		return nil, 0, fmt.Errorf("decode signing certificates: %w", err)
	}
	return certs, cacheMaxAge(res.Header.Get("Cache-Control")), nil
}

func cacheMaxAge(cacheControl string) time.Duration {
	for _, directive := range strings.Split(cacheControl, ",") {
		if value, ok := strings.CutPrefix(strings.TrimSpace(directive), "max-age="); ok {
			if seconds, err := strconv.Atoi(value); err == nil && seconds > 0 {
				return time.Duration(seconds) * time.Second
			}
		}
	}
	return 0
}

// stringField reads a string out of a decoded JWT header or payload; anything else reads as "".
func stringField(fields map[string]any, key string) string {
	if value, ok := fields[key].(string); ok {
		return value
	}
	return ""
}
