/* eslint-disable max-classes-per-file */
import { BadRequestError } from "@app/lib/errors";

export class CertificateRequestCancelledError extends Error {
  constructor(message = "Certificate request was cancelled before persistence") {
    super(message);
    this.name = "CertificateRequestCancelledError";
  }
}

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
