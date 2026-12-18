// Identity is legacy state derived from a gateway or relay's identityId. It is returned in views but never stored as a
// binding and never accepted as input.
export enum ResourceAuthMethodType {
  Aws = "aws",
  Gcp = "gcp",
  Kubernetes = "kubernetes",
  Token = "token",
  Identity = "identity"
}

export type TSettableAuthMethod = Exclude<ResourceAuthMethodType, ResourceAuthMethodType.Identity>;

export enum GcpAuthType {
  Gce = "gce",
  Iam = "iam"
}

// Api: Infisical performs the TokenReview with the configured reviewer token. Gateway: the proxying gateway does, with
// its own in-cluster service account, which needs no host or reviewer token.
export enum KubernetesTokenReviewMode {
  Api = "api",
  Gateway = "gateway"
}

// Recorded on the audit log of a refused login. The strings are frozen.
export enum LoginFailureReason {
  MethodMismatch = "method_mismatch",
  ConfigMissing = "config_missing",
  TokenReviewForbidden = "token_review_forbidden",
  TokenReviewRequestFailed = "token_review_request_failed",
  TokenReviewMalformedResponse = "token_review_malformed_response",
  TokenReviewError = "token_review_error",
  NotAServiceAccount = "not_a_service_account",
  NoAllowlistConfigured = "no_allowlist_configured",
  NamespaceNotAllowed = "namespace_not_allowed",
  NameNotAllowed = "name_not_allowed",
  AudienceNotAllowed = "audience_not_allowed",
  GatewayProxyUnavailable = "gateway_proxy_unavailable",
  GcpMalformedToken = "gcp_malformed_token",
  GcpMissingEmailClaim = "gcp_missing_email_claim",
  GcpTokenAudienceRejected = "gcp_token_audience_rejected",
  GcpTokenRejected = "gcp_token_rejected",
  GcpTokenVerificationFailed = "gcp_token_verification_failed",
  GcpTokenLifetimeRejected = "gcp_token_lifetime_rejected",
  ServiceAccountNotAllowed = "service_account_not_allowed",
  ComputeEngineDetailsMissing = "compute_engine_details_missing",
  ProjectNotAllowed = "project_not_allowed",
  ZoneNotAllowed = "zone_not_allowed",
  AwsMalformedRequest = "malformed_request",
  AwsStsRequestFailed = "sts_request_failed",
  AwsAccountIdNotAllowed = "account_id_not_allowed",
  AwsPrincipalArnNotAllowed = "principal_arn_not_allowed",
  AwsRootPrincipalNotSupported = "root_principal_not_supported",
  TokenNotAuthenticated = "token_not_authenticated"
}
