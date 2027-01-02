package kubernetes

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// errorContext is which hop a failed request was for; it picks the wording.
type errorContext struct {
	serviceName      string
	namePrefix       string
	defaultErrorName string
}

var (
	hostContext      = errorContext{serviceName: "Kubernetes host", namePrefix: "KubernetesHost", defaultErrorName: "KubernetesHostConnectionError"}
	apiServerContext = errorContext{serviceName: "Kubernetes API server", namePrefix: "Kubernetes", defaultErrorName: "KubernetesConnectionError"}
)

const (
	default401Message = "Token reviewer JWT is invalid or expired. Please verify the token reviewer JWT is correct and has not expired."
	default403Message = "Token reviewer JWT does not have permission to perform TokenReviews. Ensure the service account has the 'system:auth-delegator' ClusterRole binding."
)

var jwtLike = regexp.MustCompile(`eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){0,2}`)

// redactCredentials removes the given secrets and anything shaped like a JWT from text.
func redactCredentials(text string, secrets ...string) string {
	for _, secret := range secrets {
		if secret != "" {
			text = strings.ReplaceAll(text, secret, "[REDACTED]")
		}
	}
	return jwtLike.ReplaceAllString(text, "[REDACTED]")
}

// describeRequestError turns a failed request into the error the API
// answers with: a named 400, or a named 401 when the API server refused the
// reviewer. Credentials never reach the message.
func describeRequestError(failed *RequestError, target string, ec errorContext, credentials ...string) *errutil.Error {
	if target == "" {
		target = "server"
	}
	var described *errutil.Error
	switch {
	case failed.Failure == FailureConnectionRefused:
		described = errutil.BadRequest("Failed to connect to %s at %s: Connection refused. Verify the host URL and ensure the %s is accessible.",
			ec.serviceName, target, strings.ToLower(ec.serviceName)).WithName(ec.namePrefix + "ConnectionRefused")
	case failed.Failure == FailureHostNotFound:
		described = errutil.BadRequest("Failed to resolve %s hostname: %s. Verify the hostname is correct.", ec.serviceName, target).
			WithName(ec.namePrefix + "HostNotFound")
	case failed.Failure == FailureTimeout:
		described = errutil.BadRequest("Connection to %s at %s timed out. Verify network connectivity and firewall rules.", ec.serviceName, target).
			WithName(ec.namePrefix + "ConnectionTimeout")
	case failed.Failure == FailureSelfSignedCert:
		described = errutil.BadRequest("SSL certificate verification failed for %s at %s. The server uses a self-signed certificate. Please provide the CA certificate in the configuration.",
			ec.serviceName, target).WithName(ec.namePrefix + "CertificateError")
	case failed.Failure == FailureInvalidCert:
		described = errutil.BadRequest("SSL certificate verification failed for %s at %s. Verify the CA certificate is correct and the server certificate is valid.",
			ec.serviceName, target).WithName(ec.namePrefix + "CertificateError")
	case failed.Status > 0:
		described = describeStatus(failed, ec)
	default:
		described = errutil.BadRequest("Failed to communicate with %s at %s: %s", ec.serviceName, target, failed.Error()).WithName(ec.defaultErrorName)
	}
	described.Message = redactCredentials(described.Message, credentials...)
	return described
}

func describeStatus(failed *RequestError, ec errorContext) *errutil.Error {
	message := statusMessage(failed.Body)
	switch {
	case failed.Status == 401:
		if message == "" {
			message = default401Message
		}
		return errutil.Unauthorized("%s", message).WithName(ec.namePrefix + "TokenReviewerUnauthorized")
	case failed.Status == 403:
		if message == "" {
			message = default403Message
		}
		return errutil.Unauthorized("%s", message).WithName(ec.namePrefix + "TokenReviewerForbidden")
	case message != "":
		return errutil.BadRequest("%s", message).WithName(ec.namePrefix + "TokenReviewRequestError")
	}
	statusText := failed.StatusText
	if statusText == "" {
		statusText = "Unknown error"
	}
	return errutil.BadRequest("%s returned HTTP %d: %s", ec.namePrefix, failed.Status, statusText).WithName(ec.namePrefix + "TokenReviewRequestError")
}

// statusMessage reads the message of a Kubernetes Status body, or a plain-text body.
func statusMessage(body []byte) string {
	var status struct {
		Message any `json:"message"`
	}
	if json.Unmarshal(body, &status) == nil {
		if message, ok := status.Message.(string); ok {
			return message
		}
		var text string
		if json.Unmarshal(body, &text) == nil {
			return text
		}
		return ""
	}
	return string(body)
}

// serviceAccountFromUsername reads system:serviceaccount:<namespace>:<name>.
func serviceAccountFromUsername(username string) (namespace, name string, err error) {
	parts := strings.Split(username, ":")
	if len(parts) == 4 && parts[0] == "system" && parts[1] == "serviceaccount" {
		return parts[2], parts[3], nil
	}
	return "", "", fmt.Errorf("invalid Kubernetes service account username format: %q", username)
}
