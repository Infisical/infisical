export enum ZeroSslCertificateStatus {
  Draft = "draft",
  PendingValidation = "pending_validation",
  Issued = "issued",
  Cancelled = "cancelled",
  Revoked = "revoked",
  Expired = "expired"
}

export enum ZeroSslRevocationReason {
  Unspecified = "Unspecified",
  KeyCompromise = "keyCompromise",
  AffiliationChanged = "affiliationChanged",
  Superseded = "Superseded",
  CessationOfOperation = "cessationOfOperation"
}

export enum ZeroSslProcessorOutcome {
  Skipped = "skipped"
}

export enum ZeroSslCancelOutcome {
  Cancelled = "cancelled",
  AlreadyTerminal = "already_terminal",
  BeingIssued = "being_issued",
  AlreadyIssued = "already_issued",
  CannotCancel = "cannot_cancel",
  Retryable = "retryable",
  ApiError = "api_error",
  Error = "error"
}

export enum ZeroSslCancelTerminalReason {
  NotFound = "not_found",
  TerminalStatus = "terminal_status"
}

export enum ZeroSslValidationMethod {
  CnameCsrHash = "CNAME_CSR_HASH"
}

export const ZEROSSL_VALIDITY_DAYS_90 = 90 as const;
export const ZEROSSL_VALIDITY_DAYS_200 = 200 as const;

export type TZeroSslValidityDays = typeof ZEROSSL_VALIDITY_DAYS_90 | typeof ZEROSSL_VALIDITY_DAYS_200;

export const ZEROSSL_TERMINAL_FAILURE_STATUSES: readonly ZeroSslCertificateStatus[] = [
  ZeroSslCertificateStatus.Cancelled,
  ZeroSslCertificateStatus.Revoked,
  ZeroSslCertificateStatus.Expired
];

export const ZEROSSL_MAX_DNS_ZONES = 20;
export const ZEROSSL_VALIDATION_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const ZEROSSL_ISSUANCE_GRACE_MS = 60 * 60 * 1000;
export const ZEROSSL_DCV_SETUP_GRACE_MS = 10 * 60 * 1000;
export const ZEROSSL_POLL_CRON_SCHEDULE = "*/15 * * * *";
export const ZEROSSL_MAX_PENDING_MESSAGE_LENGTH = 1000;
export const ZEROSSL_CANCEL_BEST_EFFORT_TIMEOUT_MS = 10_000;
export const ZEROSSL_DCV_CLEANUP_MAX_ATTEMPTS = 5;
export const ZEROSSL_DCV_CLEANUP_RETRY_DELAY_MS = 5 * 60 * 1000;
