import type { TStreamEventPayload } from "../../ce/models/stream-event-payload";

// Frozen: the outbox table's status CHECK allows exactly these. A dropped delivery is deleted, not stored.
export enum StreamDeliveryStatus {
  Pending = "pending",
  Processing = "processing",
  Retry = "retry",
  Delivered = "delivered"
}

export enum StreamDeliveryOutcome {
  Delivered = "delivered",
  Retry = "retry",
  Dropped = "dropped"
}

const BACKOFF_BASE_MS = 30_000;

// Shown to customers in the delivery-failed alert, where a stale claim has no provider error to report.
const STALE_CLAIM_ERROR = "The delivery worker stopped during the final delivery attempt.";

export type TStreamDeliveryRecord = {
  id: string;
  streamId: string;
  orgId: string;
  payload: TStreamEventPayload;
  attempts: number;
};

export type TLogStreamBatchLimit = { maxLogs: number; maxBytes: number };

const sizeOf = (payload: TStreamEventPayload) => Buffer.byteLength(JSON.stringify(payload), "utf8");

// One event queued for one stream. No create(): the store inserts rows and a claim restores them.
export class StreamDelivery {
  // A delivery that fails this many times is dropped: there is no dead letter queue.
  static readonly MAX_ATTEMPTS = 5;

  // The statuses a claim picks up once nextRetryAt has passed.
  static readonly DUE_STATUSES = [StreamDeliveryStatus.Pending, StreamDeliveryStatus.Retry];

  private outgoing: TStreamEventPayload | null = null;

  private constructor(
    readonly id: string,
    readonly streamId: string,
    readonly orgId: string,
    readonly payload: TStreamEventPayload,
    private attemptsMade: number,
    private outcomeValue: StreamDeliveryOutcome | null,
    private retryImmediately: boolean,
    private error: string | null
  ) {}

  static restore(record: TStreamDeliveryRecord): StreamDelivery {
    return new StreamDelivery(
      record.id,
      record.streamId,
      record.orgId,
      record.payload,
      record.attempts,
      null,
      false,
      null
    );
  }

  // Splits deliveries into requests within the provider's limits, filling each before opening the next. A payload
  // over the byte cap goes alone, since it can't be split.
  static chunkByBatchLimit(deliveries: StreamDelivery[], limit: TLogStreamBatchLimit): StreamDelivery[][] {
    const chunks: StreamDelivery[][] = [];
    let current: StreamDelivery[] = [];
    let currentBytes = 0;

    for (const delivery of deliveries) {
      const bytes = sizeOf(delivery.outgoingPayload);
      if (bytes > limit.maxBytes) {
        if (current.length > 0) chunks.push(current);
        chunks.push([delivery]);
        current = [];
        currentBytes = 0;
      } else if (current.length + 1 > limit.maxLogs || currentBytes + bytes > limit.maxBytes) {
        chunks.push(current);
        current = [delivery];
        currentBytes = bytes;
      } else {
        current.push(delivery);
        currentBytes += bytes;
      }
    }

    if (current.length > 0) chunks.push(current);
    return chunks;
  }

  // What is sent: the stored payload, unless the stream's current options changed it for delivery.
  get outgoingPayload(): TStreamEventPayload {
    return this.outgoing ?? this.payload;
  }

  get attempts(): number {
    return this.attemptsMade;
  }

  get outcome(): StreamDeliveryOutcome | null {
    return this.outcomeValue;
  }

  get lastError(): string | null {
    return this.error;
  }

  deliverAs(payload: TStreamEventPayload): void {
    this.outgoing = payload;
  }

  markDelivered(): void {
    this.outcomeValue = StreamDeliveryOutcome.Delivered;
    this.error = null;
  }

  recordFailedAttempt(error: string): void {
    this.fail(error, false);
  }

  // The worker holding the claim never reported back. That counts as an attempt, so an event that crashes the worker
  // can't loop forever, and the retry is due at once since no destination refused it.
  expireClaim(): void {
    this.fail(STALE_CLAIM_ERROR, true);
  }

  // How long to wait before the next attempt, null unless the delivery is waiting on a retry. Exponential with
  // jitter, so every call gives a different delay; the exponent is clamped so raising the attempt cap can't make
  // it run away.
  drawRetryDelayMs(): number | null {
    if (this.outcomeValue !== StreamDeliveryOutcome.Retry) return null;
    if (this.retryImmediately) return 0;
    const exponent = Math.min(this.attemptsMade - 1, 10);
    const base = BACKOFF_BASE_MS * 2 ** exponent;
    const jitter = Math.floor(Math.random() * Math.min(base / 2, 30_000));
    return base + jitter;
  }

  toJSON(): TStreamDeliveryRecord {
    return {
      id: this.id,
      streamId: this.streamId,
      orgId: this.orgId,
      payload: this.payload,
      attempts: this.attemptsMade
    };
  }

  private fail(error: string, retryImmediately: boolean): void {
    const isFinalAttempt = this.attemptsMade + 1 >= StreamDelivery.MAX_ATTEMPTS;
    this.attemptsMade += 1;
    this.error = error;
    this.retryImmediately = retryImmediately;
    this.outcomeValue = isFinalAttempt ? StreamDeliveryOutcome.Dropped : StreamDeliveryOutcome.Retry;
  }
}
