/* eslint-disable max-classes-per-file */
import { BadRequestError } from "@app/lib/errors";

export class CertificateRequestCancelledError extends Error {
  constructor(message = "Certificate request was cancelled before persistence") {
    super(message);
    this.name = "CertificateRequestCancelledError";
  }
}

export const EXTERNAL_CA_RECHECK_INTERVAL_MS = 10_000;

const EXTERNAL_CA_RECHECK_STEPS = [
  { waitedLessThanMs: 60_000, intervalMs: EXTERNAL_CA_RECHECK_INTERVAL_MS },
  { waitedLessThanMs: 5 * 60_000, intervalMs: 30_000 },
  { waitedLessThanMs: Number.POSITIVE_INFINITY, intervalMs: 60_000 }
];

export class ExternalCaPendingError extends Error {
  readonly timeoutMessage: string;

  readonly waitLimitMs: number;

  readonly retryAfterMs?: number;

  constructor({
    message,
    timeoutMessage,
    waitLimitMs,
    retryAfterMs
  }: {
    message: string;
    timeoutMessage: string;
    waitLimitMs: number;
    retryAfterMs?: number;
  }) {
    super(message);
    this.name = "ExternalCaPendingError";
    this.timeoutMessage = timeoutMessage;
    this.waitLimitMs = waitLimitMs;
    this.retryAfterMs = retryAfterMs;
  }

  nextRecheckInMs(waitStartedAtMs: number): number | undefined {
    const now = Date.now();
    const remainingMs = waitStartedAtMs + this.waitLimitMs - now;
    if (this.retryAfterMs !== undefined) return this.retryAfterMs < remainingMs ? this.retryAfterMs : undefined;
    if (remainingMs <= EXTERNAL_CA_RECHECK_INTERVAL_MS) return undefined;
    const waitedMs = now - waitStartedAtMs;
    const { intervalMs } = EXTERNAL_CA_RECHECK_STEPS.find((step) => waitedMs < step.waitedLessThanMs)!;
    return Math.min(intervalMs, remainingMs - 1_000);
  }
}

export class RetryableCaError extends BadRequestError {
  constructor(message: string) {
    super({ message });
  }
}

export class CaOrderOutcomeUnknownError extends BadRequestError {
  constructor(message: string) {
    super({ message });
  }
}
