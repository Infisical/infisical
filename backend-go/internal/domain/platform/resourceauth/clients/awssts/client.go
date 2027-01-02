package awssts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	requestTimeout   = 30 * time.Second
	maxResponseBytes = 64 * 1024
)

// HTTPDoer is the part of *http.Client the client uses.
type HTTPDoer interface {
	Do(req *http.Request) (*http.Response, error)
}

type Client struct {
	logger *slog.Logger
	http   HTTPDoer
}

func New(logger *slog.Logger, httpClient HTTPDoer) *Client {
	return &Client{logger: logger, http: httpClient}
}

// GetCallerIdentity sends the caller's signed GetCallerIdentity request to
// STS and returns the account and ARN that signed it. A malformed request or
// an STS failure is a login refusal.
func (c *Client) GetCallerIdentity(ctx context.Context, in SignedRequest, lc models.LoginContext) (account, arn string, err error) {
	parsed, err := parseSignedRequest(in)
	if err != nil {
		message := "Malformed signed STS request"
		var refusal *errutil.Error
		if errors.As(err, &refusal) {
			message = refusal.Message
		}
		return "", "", models.RefuseLogin(models.ReasonAwsMalformedRequest, message, lc, nil)
	}

	identity, err := c.send(ctx, parsed)
	if err != nil {
		c.logger.ErrorContext(ctx, "Resource AWS Auth Login: STS verification failed",
			slog.String("resourceId", lc.ResourceID), slog.Any("error", err))
		return "", "", models.RefuseLogin(models.ReasonAwsStsRequestFailed, "STS verification failed", lc, nil)
	}
	return identity.Account, identity.Arn, nil
}

type callerIdentity struct {
	Account string `json:"Account"`
	Arn     string `json:"Arn"`
}

func (c *Client) send(ctx context.Context, parsed *parsedRequest) (*callerIdentity, error) {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, parsed.url, strings.NewReader(parsed.body))
	if err != nil {
		return nil, fmt.Errorf("build STS request: %w", err)
	}
	// STS answers in XML unless asked for JSON; a signed Accept header wins.
	req.Header.Set("Accept", "application/json, text/plain, */*")
	for name, value := range parsed.headers {
		req.Header.Set(name, value)
	}

	res, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("send STS request: %w", err)
	}
	defer func() {
		if closeErr := res.Body.Close(); closeErr != nil {
			c.logger.WarnContext(ctx, "failed to close STS response body", slog.Any("error", closeErr))
		}
	}()
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxResponseBytes))
	if err != nil {
		return nil, fmt.Errorf("read STS response: %w", err)
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return nil, fmt.Errorf("STS answered %d", res.StatusCode)
	}

	var body struct {
		GetCallerIdentityResponse struct {
			GetCallerIdentityResult *callerIdentity `json:"GetCallerIdentityResult"`
		} `json:"GetCallerIdentityResponse"`
	}
	if err := json.Unmarshal(raw, &body); err != nil || body.GetCallerIdentityResponse.GetCallerIdentityResult == nil {
		return nil, fmt.Errorf("STS response is not a GetCallerIdentity result: %w", err)
	}
	return body.GetCallerIdentityResponse.GetCallerIdentityResult, nil
}
