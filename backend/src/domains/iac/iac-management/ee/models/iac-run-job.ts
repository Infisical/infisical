import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { AuthenticationRefusedError, StateConflictError } from "@app/domains/lib/errors";

export enum IacRunJobType {
  Plan = "plan",
  Apply = "apply"
}

export enum IacRunJobStatus {
  Queued = "queued",
  Running = "running",
  Finished = "finished",
  Failed = "failed",
  Canceled = "canceled"
}

// An executor renews the lease every few seconds while it reports. Three missed renewals in a row is unusual on a
// healthy network; a shorter lease would end long applies during a brief outage.
export const IAC_JOB_LEASE_SECONDS = 120;

// How long a job may run from its claim. A run executes repository code, so without a limit a pull request could hold
// a gateway's only slot, and a hung apply the stack's lock, until someone noticed and canceled it.
const MAX_DURATION_SECONDS = {
  speculativePlan: 60 * 60,
  plan: 2 * 60 * 60,
  apply: 6 * 60 * 60
};

// Past its deadline a job is asked to stop and given this long to let the engine save state and report back. Past
// that its lease expires whatever the executor says.
export const IAC_JOB_STOP_GRACE_SECONDS = 5 * 60;

const describeDuration = (seconds: number) => {
  const hours = seconds / 3600;
  return hours === 1 ? "1 hour" : `${hours} hours`;
};

const TOKEN_PREFIX = "iacjob";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TIacRunJobRecord = {
  id: string;
  runId: string;
  projectId: string;
  stackId: string;
  type: IacRunJobType;
  status: IacRunJobStatus;
  isSpeculative: boolean;
  gatewayId: string | null;
  tokenHash: string | null;
  claimedAt: Date | null;
  leaseExpiresAt: Date | null;
  cancelRequestedAt: Date | null;
  finishedAt: Date | null;
  exitCode: number | null;
  errorMessage: string | null;
  createdAt: Date;
};

const hashToken = (secret: string) => createHash("sha256").update(secret).digest("hex");

// One plan or one apply of a run: the unit an executor claims. The job token is the only credential a run has, and it
// stops working the moment the job leaves `running`, which is what fences a lost executor out of the stack's state.
export class IacRunJob {
  private constructor(private record: TIacRunJobRecord) {}

  static create(input: {
    runId: string;
    projectId: string;
    stackId: string;
    type: IacRunJobType;
    isSpeculative: boolean;
    now: Date;
  }): IacRunJob {
    return new IacRunJob({
      id: randomUUID(),
      runId: input.runId,
      projectId: input.projectId,
      stackId: input.stackId,
      type: input.type,
      status: IacRunJobStatus.Queued,
      isSpeculative: input.isSpeculative,
      gatewayId: null,
      tokenHash: null,
      claimedAt: null,
      leaseExpiresAt: null,
      cancelRequestedAt: null,
      finishedAt: null,
      exitCode: null,
      errorMessage: null,
      createdAt: input.now
    });
  }

  static restore(record: TIacRunJobRecord): IacRunJob {
    return new IacRunJob({ ...record });
  }

  // `<prefix>.<jobId>.<secret>`: the job id is in the token so the lookup is by primary key, never by the secret.
  static parseToken(token: string): { jobId: string; secret: string } | null {
    const [prefix, jobId, secret, ...rest] = token.split(".");
    if (prefix !== TOKEN_PREFIX || !secret || rest.length > 0 || !UUID_PATTERN.test(jobId ?? "")) return null;
    return { jobId, secret };
  }

  get id() {
    return this.record.id;
  }

  get runId() {
    return this.record.runId;
  }

  get projectId() {
    return this.record.projectId;
  }

  get stackId() {
    return this.record.stackId;
  }

  get type() {
    return this.record.type;
  }

  get status() {
    return this.record.status;
  }

  get isSpeculative() {
    return this.record.isSpeculative;
  }

  get isQueued() {
    return this.record.status === IacRunJobStatus.Queued;
  }

  get isRunning() {
    return this.record.status === IacRunJobStatus.Running;
  }

  get isCancelRequested() {
    return this.record.cancelRequestedAt !== null;
  }

  get maxDurationSeconds(): number {
    if (this.record.type === IacRunJobType.Apply) return MAX_DURATION_SECONDS.apply;
    return this.record.isSpeculative ? MAX_DURATION_SECONDS.speculativePlan : MAX_DURATION_SECONDS.plan;
  }

  get deadline(): Date | null {
    if (!this.record.claimedAt) return null;
    return new Date(this.record.claimedAt.getTime() + this.maxDurationSeconds * 1000);
  }

  isPastDeadline(now: Date): boolean {
    const { deadline } = this;
    return deadline !== null && deadline <= now;
  }

  // Set when the job ran out of time rather than being stopped by someone.
  get wasStoppedAtDeadline(): boolean {
    const { deadline } = this;
    return deadline !== null && this.record.cancelRequestedAt !== null && this.record.cancelRequestedAt >= deadline;
  }

  get timeoutMessage(): string {
    const advice =
      this.record.type === IacRunJobType.Apply
        ? " Some resources may have been changed: review the state before starting another run."
        : "";
    const what = this.record.isSpeculative ? "speculative plan" : this.record.type;
    return `The ${what} ran longer than ${describeDuration(this.maxDurationSeconds)} and was stopped.${advice}`;
  }

  // Returns the token, which is never stored: only its hash is.
  claim(gatewayId: string, now: Date): string {
    if (!this.isQueued) {
      throw new StateConflictError({ message: `The job was already ${this.record.status}` });
    }
    const secret = randomBytes(32).toString("hex");
    this.record.status = IacRunJobStatus.Running;
    this.record.gatewayId = gatewayId;
    this.record.tokenHash = hashToken(secret);
    this.record.claimedAt = now;
    this.record.leaseExpiresAt = this.nextLeaseExpiry(now);
    return `${TOKEN_PREFIX}.${this.record.id}.${secret}`;
  }

  matchesSecret(secret: string): boolean {
    if (!this.record.tokenHash) return false;
    const expected = Buffer.from(this.record.tokenHash, "hex");
    const actual = Buffer.from(hashToken(secret), "hex");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  isLeaseExpired(now: Date): boolean {
    return this.isRunning && this.record.leaseExpiresAt !== null && this.record.leaseExpiresAt <= now;
  }

  // The fence. Every call a run makes passes through here, so a job that was expired, canceled or finished can no
  // longer read variables or write state, even though its container may still be running somewhere.
  assertActive(now: Date): void {
    if (!this.isRunning) {
      throw new AuthenticationRefusedError({ message: `This job is no longer running (${this.record.status})` });
    }
    if (this.isLeaseExpired(now)) {
      throw new AuthenticationRefusedError({ message: "This job's lease has expired" });
    }
  }

  // Past the deadline a renewal asks the executor to stop, and never extends the lease beyond the grace period.
  renewLease(now: Date): void {
    this.assertActive(now);
    if (this.isPastDeadline(now)) this.requestCancel(now);
    this.record.leaseExpiresAt = this.nextLeaseExpiry(now);
  }

  // A running job is asked to stop and stays `running` until its executor reports back, so the engine can finish
  // writing state. The lease still bounds how long that can take.
  requestCancel(now: Date): void {
    if (this.isRunning && !this.record.cancelRequestedAt) this.record.cancelRequestedAt = now;
  }

  finish(exitCode: number, now: Date): void {
    this.assertActive(now);
    this.record.status = exitCode === 0 ? IacRunJobStatus.Finished : IacRunJobStatus.Failed;
    this.record.exitCode = exitCode;
    this.end(now);
  }

  fail(message: string, now: Date): void {
    if (!this.isQueued && !this.isRunning) return;
    this.record.status = IacRunJobStatus.Failed;
    this.record.errorMessage = message;
    this.end(now);
  }

  cancel(now: Date): void {
    if (!this.isQueued && !this.isRunning) return;
    this.record.status = IacRunJobStatus.Canceled;
    this.end(now);
  }

  private nextLeaseExpiry(now: Date): Date {
    const renewed = now.getTime() + IAC_JOB_LEASE_SECONDS * 1000;
    const { deadline } = this;
    if (!deadline) return new Date(renewed);
    return new Date(Math.min(renewed, deadline.getTime() + IAC_JOB_STOP_GRACE_SECONDS * 1000));
  }

  toJSON(): TIacRunJobRecord {
    return { ...this.record };
  }

  private end(now: Date): void {
    this.record.finishedAt = now;
    this.record.leaseExpiresAt = null;
    this.record.tokenHash = null;
  }
}
