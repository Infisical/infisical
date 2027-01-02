package models

import (
	"maps"

	"github.com/infisical/api/internal/platform/errutil"
)

// GcpAuthType is which GCP credential a resource presents.
type GcpAuthType string

const (
	GcpAuthGce GcpAuthType = "gce"
	GcpAuthIam GcpAuthType = "iam"
)

// KubernetesTokenReviewMode is who performs the TokenReview. Api: Infisical,
// with the configured reviewer token. Gateway: the proxying gateway, with its
// own in-cluster service account, which needs no host or reviewer token.
type KubernetesTokenReviewMode string

const (
	TokenReviewModeAPI     KubernetesTokenReviewMode = "api"
	TokenReviewModeGateway KubernetesTokenReviewMode = "gateway"
)

// LoginFailureReason is recorded on the audit log of a refused login. The strings are frozen.
type LoginFailureReason string

const (
	ReasonMethodMismatch               LoginFailureReason = "method_mismatch"
	ReasonConfigMissing                LoginFailureReason = "config_missing"
	ReasonTokenReviewForbidden         LoginFailureReason = "token_review_forbidden"
	ReasonTokenReviewRequestFailed     LoginFailureReason = "token_review_request_failed"
	ReasonTokenReviewMalformedResponse LoginFailureReason = "token_review_malformed_response"
	ReasonTokenReviewError             LoginFailureReason = "token_review_error"
	ReasonNotAServiceAccount           LoginFailureReason = "not_a_service_account"
	ReasonNoAllowlistConfigured        LoginFailureReason = "no_allowlist_configured"
	ReasonNamespaceNotAllowed          LoginFailureReason = "namespace_not_allowed"
	ReasonNameNotAllowed               LoginFailureReason = "name_not_allowed"
	ReasonAudienceNotAllowed           LoginFailureReason = "audience_not_allowed"
	ReasonGatewayProxyUnavailable      LoginFailureReason = "gateway_proxy_unavailable"
	ReasonGcpMalformedToken            LoginFailureReason = "gcp_malformed_token"
	ReasonGcpMissingEmailClaim         LoginFailureReason = "gcp_missing_email_claim"
	ReasonGcpTokenAudienceRejected     LoginFailureReason = "gcp_token_audience_rejected"
	ReasonGcpTokenRejected             LoginFailureReason = "gcp_token_rejected"
	ReasonGcpTokenVerificationFailed   LoginFailureReason = "gcp_token_verification_failed"
	ReasonGcpTokenLifetimeRejected     LoginFailureReason = "gcp_token_lifetime_rejected"
	ReasonServiceAccountNotAllowed     LoginFailureReason = "service_account_not_allowed"
	ReasonComputeEngineDetailsMissing  LoginFailureReason = "compute_engine_details_missing"
	ReasonProjectNotAllowed            LoginFailureReason = "project_not_allowed"
	ReasonZoneNotAllowed               LoginFailureReason = "zone_not_allowed"
	ReasonAwsMalformedRequest          LoginFailureReason = "malformed_request"
	ReasonAwsStsRequestFailed          LoginFailureReason = "sts_request_failed"
	ReasonAwsAccountIDNotAllowed       LoginFailureReason = "account_id_not_allowed"
	ReasonAwsPrincipalArnNotAllowed    LoginFailureReason = "principal_arn_not_allowed"
	ReasonTokenNotAuthenticated        LoginFailureReason = "token_not_authenticated"
)

// LoginContext names the resource a login is for; every refusal carries it.
type LoginContext struct {
	ResourceID   string
	OrgID        string
	ResourceName string
}

// LoginRefusalError is a refused login. The client sees a 401 with Message; the
// owner's router reads Details (reasonCode, resourceId, orgId, resourceName
// and what the caller presented) for the login-failed audit log.
type LoginRefusalError struct {
	Reason  LoginFailureReason
	Message string
	Details map[string]any
}

// RefuseLogin builds a refusal. extra holds what the caller presented (account id, namespace, ...).
func RefuseLogin(reason LoginFailureReason, message string, lc LoginContext, extra map[string]any) *LoginRefusalError {
	details := map[string]any{"reasonCode": string(reason)}
	maps.Copy(details, extra)
	details["resourceId"] = lc.ResourceID
	details["orgId"] = lc.OrgID
	details["resourceName"] = lc.ResourceName
	return &LoginRefusalError{Reason: reason, Message: message, Details: details}
}

func (e *LoginRefusalError) Error() string { return e.Message }

// Unwrap makes the HTTP layer answer 401 without the details, as the TS boundary does.
func (e *LoginRefusalError) Unwrap() error { return errutil.Unauthorized("%s", e.Message) }
