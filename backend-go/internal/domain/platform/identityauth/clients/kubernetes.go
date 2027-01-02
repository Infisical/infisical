package clients

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	k8s "github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	kubernetesTokenReviewPath = "/apis/authentication.k8s.io/v1/tokenreviews"
	kubernetesProbeToken      = "test-token-for-permission-validation" //nolint:gosec // a placeholder the API server is expected to reject
	// gatewayServiceAccountAction tells a gateway to answer with its own service account.
	gatewayServiceAccountAction = "use-k8s-sa"
)

// KubernetesAPI probes and reviews against a Kubernetes API server. Direct requests go out
// through the transport's egress policy.
type KubernetesAPI struct {
	Transport *k8s.Client
	Logger    *slog.Logger
}

func (c *KubernetesAPI) DirectTarget(kubernetesHost, caCert string, verifyTLSCertificate bool) k8s.Target {
	return c.Transport.DirectExecutor(kubernetesHost, caCert, verifyTLSCertificate)
}

// kubernetesHop is which hop a failed request was for; it picks the wording.
type kubernetesHop struct {
	serviceName       string
	namePrefix        string
	defaultErrorName  string
	default401Message string
	default403Message string
}

const (
	reviewerUnauthorizedMessage = "Token reviewer JWT is invalid or expired. Please verify the token reviewer JWT is correct and has not expired."
	reviewerForbiddenMessage    = "Token reviewer JWT does not have permission to perform TokenReviews. Ensure the service account has the 'system:auth-delegator' ClusterRole binding."
)

var (
	kubernetesHostHop = kubernetesHop{"Kubernetes host", "KubernetesHost", "KubernetesHostConnectionError", reviewerUnauthorizedMessage, reviewerForbiddenMessage}
	kubernetesAPIHop  = kubernetesHop{"Kubernetes API server", "Kubernetes", "KubernetesConnectionError", reviewerUnauthorizedMessage, reviewerForbiddenMessage}
	gatewayProxyHop   = kubernetesHop{
		"gateway proxy", "Gateway", "GatewayConnectionError",
		"Gateway service account is not authorized to perform TokenReviews. Verify the gateway has the 'system:auth-delegator' ClusterRole binding.",
		"Gateway service account does not have permission to perform TokenReviews. Ensure it has the 'system:auth-delegator' ClusterRole binding.",
	}
)

var jwtShaped = regexp.MustCompile(`eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){0,2}`)

// redactKubernetesCredentials removes the given secrets and anything shaped like a JWT.
func redactKubernetesCredentials(text string, secrets ...string) string {
	for _, secret := range secrets {
		if secret != "" {
			text = strings.ReplaceAll(text, secret, "[REDACTED]")
		}
	}
	return jwtShaped.ReplaceAllString(text, "[REDACTED]")
}

// describeKubernetesFailure turns a request that got no usable answer into the named error the
// API sends. Credentials never reach the message.
func describeKubernetesFailure(failed *k8s.RequestError, target string, hop *kubernetesHop, credentials ...string) *errutil.Error {
	if target == "" {
		target = "server"
	}
	var described *errutil.Error
	switch failed.Failure {
	case k8s.FailureBlocked:
		return errutil.BadRequest("Local IPs not allowed as URL")
	case k8s.FailureConnectionRefused:
		described = errutil.BadRequest("Failed to connect to %s at %s: Connection refused. Verify the host URL and ensure the %s is accessible.",
			hop.serviceName, target, strings.ToLower(hop.serviceName)).WithName(hop.namePrefix + "ConnectionRefused")
	case k8s.FailureHostNotFound:
		described = errutil.BadRequest("Failed to resolve %s hostname: %s. Verify the hostname is correct.", hop.serviceName, target).
			WithName(hop.namePrefix + "HostNotFound")
	case k8s.FailureTimeout:
		described = errutil.BadRequest("Connection to %s at %s timed out. Verify network connectivity and firewall rules.", hop.serviceName, target).
			WithName(hop.namePrefix + "ConnectionTimeout")
	case k8s.FailureSelfSignedCert:
		described = errutil.BadRequest("SSL certificate verification failed for %s at %s. The server uses a self-signed certificate. Please provide the CA certificate in the configuration.",
			hop.serviceName, target).WithName(hop.namePrefix + "CertificateError")
	case k8s.FailureInvalidCert:
		described = errutil.BadRequest("SSL certificate verification failed for %s at %s. Verify the CA certificate is correct and the server certificate is valid.",
			hop.serviceName, target).WithName(hop.namePrefix + "CertificateError")
	default:
		described = errutil.BadRequest("Failed to communicate with %s at %s: %s", hop.serviceName, target, failed.Error()).WithName(hop.defaultErrorName)
	}
	described.Message = redactKubernetesCredentials(described.Message, credentials...)
	return described
}

// describeKubernetesStatus is the error for a review the API server answered with a failure
// status. A 401 or 403 means it refused the reviewer, which refuses the login.
func describeKubernetesStatus(res *k8s.Response, hop *kubernetesHop, credentials ...string) *errutil.Error {
	message := kubernetesStatusMessage(res.Body)
	var described *errutil.Error
	switch {
	case res.Status == http.StatusUnauthorized:
		if message == "" {
			message = hop.default401Message
		}
		described = errutil.Unauthorized("%s", message).WithName(hop.namePrefix + "TokenReviewerUnauthorized")
	case res.Status == http.StatusForbidden:
		if message == "" {
			message = hop.default403Message
		}
		described = errutil.Unauthorized("%s", message).WithName(hop.namePrefix + "TokenReviewerForbidden")
	case message != "":
		described = errutil.BadRequest("%s", message).WithName(hop.namePrefix + "TokenReviewRequestError")
	default:
		described = errutil.BadRequest("%s returned HTTP %d: %s", hop.namePrefix, res.Status, statusText(res.Status)).
			WithName(hop.namePrefix + "TokenReviewRequestError")
	}
	described.Message = redactKubernetesCredentials(described.Message, credentials...)
	return described
}

func statusText(status int) string {
	if text := http.StatusText(status); text != "" {
		return text
	}
	return "Unknown error"
}

// kubernetesStatusMessage reads the message of a Kubernetes Status body, or a plain-text body.
func kubernetesStatusMessage(body []byte) string {
	var status struct {
		Message any `json:"message"`
	}
	if json.Unmarshal(body, &status) == nil {
		message, _ := status.Message.(string) //nolint:errcheck // a missing or mistyped value reads as empty
		return message
	}
	var text string
	if json.Unmarshal(body, &text) == nil {
		return text
	}
	return string(body)
}

// probeFailure is the error for a probe request that failed before an answer. A 400 raised on
// the way (a gateway tunnel failure, a refused address) passes through.
func probeFailure(err error, target k8s.Target, hop *kubernetesHop, viaGateway bool, fallbackName, fallbackMessage string, credentials ...string) error {
	var refusal *errutil.Error
	if errors.As(err, &refusal) && refusal.Status == http.StatusBadRequest {
		return err
	}
	var failed *k8s.RequestError
	if errors.As(err, &failed) {
		name := target.Name
		if viaGateway {
			name = ""
		}
		return describeKubernetesFailure(failed, name, hop, credentials...).WithErr(err)
	}
	return errutil.BadRequest("%s: %s", fallbackMessage, err.Error()).WithName(fallbackName).WithErr(err)
}

func (c *KubernetesAPI) ValidateHostConnectivity(ctx context.Context, target k8s.Target, viaGateway bool) error {
	hop, errorName := kubernetesHostHop, "KubernetesHostConnectionError"
	fallback := "Failed to connect to Kubernetes host at " + target.Name
	if viaGateway {
		hop, errorName, fallback = gatewayProxyHop, "GatewayConnectionError", "Failed to connect to Kubernetes through gateway"
	}
	res, err := target.Executor(ctx, "get", "/version", nil, nil)
	if err != nil {
		c.Logger.ErrorContext(ctx, "Failed to connect to Kubernetes host", slog.Any("error", err))
		return probeFailure(err, target, &hop, viaGateway, errorName, fallback)
	}
	if res.Status >= 500 {
		return errutil.BadRequest("Kubernetes API returned server error: %d - %s", res.Status, http.StatusText(res.Status)).WithName(errorName)
	}
	return nil
}

func (c *KubernetesAPI) ValidateTokenReviewerPermissions(ctx context.Context, target k8s.Target, reviewerJWT string, viaGateway bool) error {
	gatewayReviews := viaGateway && reviewerJWT == ""
	hop, errorName := kubernetesAPIHop, "TokenReviewerPermissionError"
	if viaGateway {
		hop = gatewayProxyHop
	}
	if gatewayReviews {
		errorName = "GatewayTokenReviewPermissionError"
	}
	headers := map[string]string{"Content-Type": "application/json"}
	if reviewerJWT != "" {
		headers["Authorization"] = "Bearer " + reviewerJWT
	}
	res, err := target.Executor(ctx, "post", kubernetesTokenReviewPath, tokenReviewBody(kubernetesProbeToken, ""), headers)
	if err != nil {
		c.Logger.ErrorContext(ctx, "Failed to validate token reviewer permissions",
			slog.String("reason", redactKubernetesCredentials(err.Error(), reviewerJWT)))
		return probeFailure(err, target, &hop, viaGateway, errorName, "Failed to validate token reviewer permissions", reviewerJWT)
	}
	message := kubernetesObjectMessage(res.Body)
	switch {
	case res.Status == http.StatusUnauthorized && gatewayReviews:
		return errutil.BadRequest("Gateway service account is not authorized. Verify the gateway is deployed correctly and has a valid service account.").WithName(errorName)
	case res.Status == http.StatusUnauthorized:
		return errutil.BadRequest("The token reviewer JWT is invalid or expired. Please provide a valid service account token with TokenReview permissions.").WithName(errorName)
	case res.Status == http.StatusForbidden:
		if message == "" && gatewayReviews {
			message = "Gateway service account does not have permission to perform TokenReviews."
		} else if message == "" {
			message = "The token reviewer JWT does not have permission to perform TokenReviews."
		}
		return errutil.BadRequest("%s. Ensure the service account has the 'system:auth-delegator' ClusterRole binding.", message).WithName(errorName)
	case res.Status >= 200 && res.Status < 300:
		return nil
	}
	if message == "" {
		message = http.StatusText(res.Status)
	}
	return errutil.BadRequest("Unexpected response from Kubernetes API: %d - %s", res.Status, message).WithName(errorName)
}

func tokenReviewBody(token, audience string) map[string]any {
	spec := map[string]any{"token": token}
	if audience != "" {
		spec["audiences"] = []string{audience}
	}
	return map[string]any{"apiVersion": "authentication.k8s.io/v1", "kind": "TokenReview", "spec": spec}
}

// kubernetesObjectMessage reads the `message` of a JSON object body, "" when there is none.
func kubernetesObjectMessage(body []byte) string {
	var object struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(body, &object) != nil {
		return ""
	}
	return object.Message
}

// Review asks the API server who the service account token belongs to.
func (c *KubernetesAPI) Review(ctx context.Context, in *service.KubernetesReviewRequest) (*service.KubernetesReview, error) {
	hop, fallbackName, fallbackMessage := kubernetesAPIHop, "KubernetesTokenReviewError", "Unexpected error during token review"
	headers := map[string]string{"Content-Type": "application/json"}
	credentials := []string{in.ReviewerJWT, in.ServiceAccountJWT}
	if in.UseGatewayServiceAccount {
		hop, fallbackName, fallbackMessage = gatewayProxyHop, "GatewayTokenReviewError", "Unexpected error during gateway token review"
		headers["x-infisical-action"] = gatewayServiceAccountAction
		credentials = []string{in.ServiceAccountJWT}
	} else {
		headers["Authorization"] = "Bearer " + in.ReviewerJWT
	}

	res, err := in.Target.Executor(ctx, "post", kubernetesTokenReviewPath, tokenReviewBody(in.ServiceAccountJWT, in.AllowedAudience), headers)
	if err != nil {
		// Never log the request: its body is the TokenReview, which holds the service account token.
		c.Logger.ErrorContext(ctx, "Kubernetes token review request error", slog.String("identityId", in.IdentityID),
			slog.String("host", in.Target.Name), slog.String("reason", redactKubernetesCredentials(err.Error(), credentials...)))
		var failed *k8s.RequestError
		if errors.As(err, &failed) {
			return nil, describeKubernetesFailure(failed, in.Target.Name, &hop, credentials...).WithErr(err)
		}
		var refusal *errutil.Error
		if errors.As(err, &refusal) && (refusal.Status == http.StatusBadRequest || refusal.Status == http.StatusUnauthorized || refusal.Status == http.StatusNotFound) {
			return nil, err
		}
		message := err.Error()
		if message == "" {
			message = fallbackMessage
		}
		return nil, errutil.BadRequest("%s", message).WithName(fallbackName).WithErr(err)
	}
	if res.Status < 200 || res.Status >= 300 {
		level := slog.LevelError
		if res.Status == http.StatusUnauthorized || res.Status == http.StatusForbidden {
			level = slog.LevelWarn
		}
		c.Logger.Log(ctx, level, "Kubernetes token review request error", slog.String("identityId", in.IdentityID),
			slog.String("host", in.Target.Name), slog.Int("status", res.Status))
		return nil, describeKubernetesStatus(res, &hop, credentials...)
	}

	if body := strings.TrimSpace(string(res.Body)); body == "" || body == "null" {
		return nil, nil
	}
	var answer struct {
		Status *struct {
			Error         *string `json:"error"`
			Authenticated bool    `json:"authenticated"`
			User          struct {
				Username string `json:"username"`
			} `json:"user"`
			Audiences []string `json:"audiences"`
		} `json:"status"`
	}
	if err := json.Unmarshal(res.Body, &answer); err != nil {
		return nil, errutil.BadRequest("%s", fmt.Sprintf("The Kubernetes API server did not return a token review: %s", err.Error())).WithName(fallbackName)
	}
	if answer.Status == nil {
		return &service.KubernetesReview{}, nil
	}
	return &service.KubernetesReview{
		HasStatus: true, Error: answer.Status.Error, Authenticated: answer.Status.Authenticated,
		Username: answer.Status.User.Username, Audiences: answer.Status.Audiences,
	}, nil
}
