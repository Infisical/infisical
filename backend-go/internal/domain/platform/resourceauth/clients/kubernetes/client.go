package kubernetes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	tokenReviewAPIVersion = "authentication.k8s.io/v1"
	tokenReviewKind       = "TokenReview"
	tokenReviewPath       = "/apis/authentication.k8s.io/v1/tokenreviews"
	tokenReviewProbeToken = "test-token-for-permission-validation" //nolint:gosec // a placeholder the API server is expected to reject
)

// Options are the instance settings that decide which hosts may be dialed.
type Options struct {
	// DevelopmentMode and AllowInternalIPConnections lift the refusal of private and internal addresses.
	DevelopmentMode            bool
	AllowInternalIPConnections bool
}

type Client struct {
	logger    *slog.Logger
	hosts     *hostPolicy
	roundTrip func(transport *http.Transport, req *http.Request) (*http.Response, error)
}

func New(logger *slog.Logger, opts Options) *Client {
	return &Client{
		logger: logger,
		hosts:  &hostPolicy{developmentMode: opts.DevelopmentMode, allowInternal: opts.AllowInternalIPConnections, lookup: lookupIPs},
		roundTrip: func(transport *http.Transport, req *http.Request) (*http.Response, error) {
			return transport.RoundTrip(req)
		},
	}
}

// AssertHostAllowed refuses a host that resolves to a private or internal
// address. The host is operator-supplied and Infisical POSTs to it on every
// login, so without this an org admin could use the auth config to reach
// hosts inside Infisical's own network. It does a DNS lookup.
func (c *Client) AssertHostAllowed(ctx context.Context, kubernetesHost string) error {
	target, err := url.Parse(withHostScheme(kubernetesHost))
	if err != nil {
		return errutil.InternalServer("Failed to validate Kubernetes host").WithErrf("AssertHostAllowed: %w", err)
	}
	_, err = c.hosts.resolvePublic(ctx, target)
	var refusal *errutil.Error
	if errors.As(err, &refusal) {
		return errutil.BadRequest("Kubernetes host '%s' is not an allowed address: %s. Use an address Infisical can reach over the public internet, or use Token or AWS auth for a private cluster.",
			kubernetesHost, refusal.Message).WithErr(err)
	}
	if err != nil {
		return errutil.InternalServer("Failed to validate Kubernetes host").WithErrf("AssertHostAllowed(%s): %w", kubernetesHost, err)
	}
	return nil
}

// ReachabilityCheck is the config-time probe of a Kubernetes destination.
type ReachabilityCheck struct {
	Target Target
	// TokenReviewerJwt is empty when the incoming token will review itself.
	TokenReviewerJwt  string
	IsGatewayReviewer bool
}

// ValidateReachable checks that /version is reachable and that the reviewer
// may create TokenReviews, so a bad host or reviewer surfaces when the config
// is saved rather than when a gateway later fails to start. Failures are 400s.
func (c *Client) ValidateReachable(ctx context.Context, check ReachabilityCheck) error {
	target := check.Target.Name
	classify := func(err error, ec errorContext) error {
		// Checked before anything else: the proxy layer wraps an aborted tunnel as an error whose message is just
		// "canceled". A gateway that is not a pod in the cluster has no service account to review with, so the
		// request never completes.
		if check.IsGatewayReviewer {
			return errutil.BadRequest("The selected gateway could not review the token with its own service account. Gateway as Reviewer requires that gateway to run as a pod inside the cluster with the system:auth-delegator ClusterRole. Use the token reviewer JWT mode for a gateway outside the cluster.")
		}
		var failed *RequestError
		if errors.As(err, &failed) {
			return describeRequestError(failed, target, ec, check.TokenReviewerJwt)
		}
		return errutil.BadRequest("Failed to reach the Kubernetes API server at %s: %s", target, clientMessage(err)).WithErr(err)
	}

	version, err := check.Target.Executor(ctx, "get", "/version", nil, nil)
	if err != nil {
		return classify(err, hostContext)
	}
	// 401/403 are fine: /version can require authentication. A 404 means the address does not serve the Kubernetes
	// API at all, which is the common typo.
	if version.Status == http.StatusNotFound {
		return errutil.BadRequest("%s does not look like a Kubernetes API server: /version returned 404. Verify the host and port.", target)
	}
	if version.Status >= 500 {
		return errutil.BadRequest("Kubernetes API server at %s returned %d. Verify the host is correct and healthy.", target, version.Status)
	}

	// Nothing to probe when Infisical will fall back to letting the incoming token review itself: that token does
	// not exist until a gateway actually logs in.
	if check.TokenReviewerJwt == "" && !check.IsGatewayReviewer {
		return nil
	}
	headers := map[string]string{"Content-Type": "application/json"}
	// The gateway reviews with its own service account, so ours would be both ignored at the far end and exposed
	// to whichever gateway was chosen. The login path omits it for the same reason.
	if !check.IsGatewayReviewer && check.TokenReviewerJwt != "" {
		headers["Authorization"] = "Bearer " + check.TokenReviewerJwt
	}
	review, err := check.Target.Executor(ctx, "post", tokenReviewPath, tokenReviewBody(tokenReviewProbeToken, ""), headers)
	if err != nil {
		return classify(err, apiServerContext)
	}

	reviewer := "The token reviewer JWT"
	if check.IsGatewayReviewer {
		reviewer = "The gateway's own service account"
	}
	switch {
	case review.Status == http.StatusUnauthorized && check.IsGatewayReviewer:
		return errutil.BadRequest("%s is not authorized against the Kubernetes API server. Verify the gateway is deployed correctly.", reviewer)
	case review.Status == http.StatusUnauthorized:
		return errutil.BadRequest("%s is invalid or expired. Provide a valid service account token.", reviewer)
	case review.Status == http.StatusForbidden:
		return errutil.BadRequest("%s cannot perform TokenReviews. Ensure its service account has the 'system:auth-delegator' ClusterRole binding.", reviewer)
	case review.Status >= 400:
		message := objectMessage(review.Body)
		if message == "" {
			message = fmt.Sprintf("HTTP %d", review.Status)
		}
		return errutil.BadRequest("Kubernetes API server rejected the token review check: %s", message)
	}
	return nil
}

// clientMessage is the text of an error safe to show: a 4xx's own message, otherwise the error's.
func clientMessage(err error) string {
	var refusal *errutil.Error
	if errors.As(err, &refusal) {
		return refusal.Message
	}
	return err.Error()
}

func tokenReviewBody(token, audience string) map[string]any {
	spec := map[string]any{"token": token}
	if audience != "" {
		spec["audiences"] = []string{audience}
	}
	return map[string]any{"apiVersion": tokenReviewAPIVersion, "kind": tokenReviewKind, "spec": spec}
}

// objectMessage reads the `message` of a JSON object body, "" when there is none.
func objectMessage(body []byte) string {
	var object struct {
		Message *string `json:"message"`
	}
	if json.Unmarshal(body, &object) != nil || object.Message == nil {
		return ""
	}
	return *object.Message
}

// TokenReview is a login's request to review a presented service account token.
type TokenReview struct {
	Jwt    string
	Target Target
	// TokenReviewerJwt is empty when no reviewer is configured: the incoming token then reviews itself, which
	// works because the Helm chart grants the gateway's service account system:auth-delegator.
	TokenReviewerJwt  string
	IsGatewayReviewer bool
	AllowedAudience   string
	Login             models.LoginContext
}

// ReviewServiceAccountToken asks the API server who the token belongs to.
// Every failure is a login refusal with its reason code.
func (c *Client) ReviewServiceAccountToken(ctx context.Context, in TokenReview) (models.ReviewedServiceAccount, error) {
	none := models.ReviewedServiceAccount{}
	host := in.Target.Name
	headers := map[string]string{"Content-Type": "application/json"}
	// The gateway reviewer supplies its own credential at the far end, so sending one here would override it.
	if !in.IsGatewayReviewer {
		reviewer := in.TokenReviewerJwt
		if reviewer == "" {
			reviewer = in.Jwt
		}
		headers["Authorization"] = "Bearer " + reviewer
	}

	res, err := in.Target.Executor(ctx, "post", tokenReviewPath, tokenReviewBody(in.Jwt, in.AllowedAudience), headers)
	if err != nil {
		var failed *RequestError
		isRequestError := errors.As(err, &failed)
		status := 0
		if isRequestError {
			status = failed.Status
		}
		// Never log the request: its body is the TokenReview, which contains the service account token.
		c.logger.ErrorContext(ctx, "Resource Kubernetes Auth Login: token review request failed",
			slog.String("resourceId", in.Login.ResourceID), slog.String("kubernetesHost", host), slog.Int("status", status),
			slog.String("reason", redactCredentials(err.Error(), in.TokenReviewerJwt, in.Jwt)))
		reason := models.ReasonTokenReviewRequestFailed
		if status == http.StatusUnauthorized || status == http.StatusForbidden {
			reason = models.ReasonTokenReviewForbidden
		}
		message := fmt.Sprintf("Could not reach the Kubernetes API server at %s to review the service account token.", host)
		if isRequestError {
			message = describeRequestError(failed, host, apiServerContext, in.TokenReviewerJwt, in.Jwt).Message
		}
		return none, models.RefuseLogin(reason, message, in.Login, nil)
	}

	// A rejected review comes back as a Status object, where `status` is the string "Failure" rather than the
	// TokenReview result. Anything that is not an object fails the same way.
	var review struct {
		Status json.RawMessage `json:"status"`
	}
	var result struct {
		Error         *string `json:"error"`
		Authenticated bool    `json:"authenticated"`
		User          struct {
			Username string `json:"username"`
		} `json:"user"`
		Audiences []string `json:"audiences"`
	}
	if json.Unmarshal(res.Body, &review) != nil || len(review.Status) == 0 || review.Status[0] != '{' || json.Unmarshal(review.Status, &result) != nil {
		reason := objectMessage(res.Body)
		if reason == "" {
			reason = "the response did not contain a review result"
		}
		return none, models.RefuseLogin(models.ReasonTokenReviewMalformedResponse,
			"The Kubernetes API server did not return a token review: "+reason, in.Login, nil)
	}
	if result.Error != nil {
		return none, models.RefuseLogin(models.ReasonTokenReviewError, "Kubernetes token review failed: "+*result.Error, in.Login, nil)
	}
	if !result.Authenticated {
		return none, models.RefuseLogin(models.ReasonTokenNotAuthenticated,
			"Access denied: the Kubernetes service account token is not authenticated.", in.Login, nil)
	}
	namespace, name, err := serviceAccountFromUsername(result.User.Username)
	if err != nil {
		return none, models.RefuseLogin(models.ReasonNotAServiceAccount,
			fmt.Sprintf("Access denied: '%s' is not a Kubernetes service account. The gateway must authenticate with a service account token.", result.User.Username),
			in.Login, nil)
	}
	audiences := result.Audiences
	if audiences == nil {
		audiences = []string{}
	}
	return models.ReviewedServiceAccount{Namespace: namespace, ServiceAccountName: name, Audiences: audiences}, nil
}
