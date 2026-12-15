import { randomUUID } from "node:crypto";

import {
  AppConnectionCredentialRotationStatus,
  AppConnectionCredentialRotationStrategy
} from "./app-connection-credential-rotation-enums";
import { RotationSchedule, TRotateAtUtc, TRotationTiming } from "./rotation-schedule";

// Two credentials take turns: a rotation issues into the idle slot, then revokes what that slot held.
const GENERATED_CREDENTIAL_SLOTS = 2;

export type TCredentialRotationRecord = {
  id: string;
  connectionId: string;
  strategy: AppConnectionCredentialRotationStrategy;
  encryptedStrategyConfig: Buffer;
  rotationInterval: number;
  rotateAtUtc: TRotateAtUtc;
  rotationStatus: AppConnectionCredentialRotationStatus;
  lastRotationAttemptedAt: Date | null;
  lastRotatedAt: Date | null;
  encryptedLastRotationMessage: Buffer | null;
  lastRotationJobId: string | null;
  nextRotationAt: Date | null;
  activeIndex: number;
  encryptedGeneratedCredentials: Buffer;
  createdAt: Date;
  updatedAt: Date;
};

type TChangedField = keyof Omit<
  TCredentialRotationRecord,
  "id" | "connectionId" | "strategy" | "encryptedStrategyConfig" | "createdAt" | "updatedAt"
>;

export type TCredentialRotationChanges = Partial<Pick<TCredentialRotationRecord, TChangedField>>;

export type TScheduleChange = { rotationInterval?: number; rotateAtUtc?: TRotateAtUtc };

type TRotationOutcome = {
  now: Date;
  jobId: string;
  // Lives on the connection, so the service passes it in.
  isAutoRotationEnabled: boolean;
  isManualRotation: boolean;
  timing: TRotationTiming;
};

/** Always encrypted here: the service encrypts what it stores and decrypts what a provider needs. */
export class CredentialRotation {
  private readonly changedFields = new Set<TChangedField>();

  private constructor(
    readonly id: string,
    readonly connectionId: string,
    readonly strategy: AppConnectionCredentialRotationStrategy,
    readonly encryptedStrategyConfig: Buffer,
    private schedule: RotationSchedule,
    private status: AppConnectionCredentialRotationStatus,
    private attemptedAt: Date | null,
    private rotatedAt: Date | null,
    private encryptedMessage: Buffer | null,
    private jobId: string | null,
    private nextRunAt: Date | null,
    private activeSlot: number,
    private encryptedGenerated: Buffer,
    private readonly createdAt: Date,
    private readonly updatedAt: Date
  ) {}

  // Rotation starts by issuing its first credential, which counts as a manual rotation made now.
  static create(input: {
    connectionId: string;
    strategy: AppConnectionCredentialRotationStrategy;
    encryptedStrategyConfig: Buffer;
    encryptedGeneratedCredentials: Buffer;
    rotationInterval: number;
    rotateAtUtc: TRotateAtUtc;
    now: Date;
    timing: TRotationTiming;
  }) {
    const schedule = RotationSchedule.of(input.rotationInterval, input.rotateAtUtc);
    return new CredentialRotation(
      randomUUID(),
      input.connectionId,
      input.strategy,
      input.encryptedStrategyConfig,
      schedule,
      AppConnectionCredentialRotationStatus.Success,
      input.now,
      input.now,
      null,
      null,
      schedule.nextRunAfter(input.now, true, input.timing),
      0,
      input.encryptedGeneratedCredentials,
      input.now,
      input.now
    );
  }

  static restore(record: TCredentialRotationRecord) {
    return new CredentialRotation(
      record.id,
      record.connectionId,
      record.strategy,
      record.encryptedStrategyConfig,
      RotationSchedule.restore(record.rotationInterval, record.rotateAtUtc),
      record.rotationStatus,
      record.lastRotationAttemptedAt,
      record.lastRotatedAt,
      record.encryptedLastRotationMessage,
      record.lastRotationJobId,
      record.nextRotationAt,
      record.activeIndex,
      record.encryptedGeneratedCredentials,
      record.createdAt,
      record.updatedAt
    );
  }

  get rotationInterval() {
    return this.schedule.interval;
  }

  get rotateAtUtc() {
    return this.schedule.rotateAtUtc;
  }

  get lastRotatedAt() {
    return this.rotatedAt;
  }

  get nextRotationAt() {
    return this.nextRunAt;
  }

  get encryptedGeneratedCredentials() {
    return this.encryptedGenerated;
  }

  // The slot the next rotation issues into.
  get inactiveIndex() {
    return (this.activeSlot + 1) % GENERATED_CREDENTIAL_SLOTS;
  }

  // Keeps the schedule. Callers pause through AppConnection.pauseRotation, which also turns off the flag readers check.
  pause() {
    this.setNextRun(null);
  }

  /**
   * Resumes a paused rotation, counting from its last rotation (or now, if it never ran). A rotation that is not
   * paused only takes the new schedule, as reschedule does.
   */
  resume(change: TScheduleChange, now: Date, timing: TRotationTiming) {
    if (this.nextRunAt) {
      this.reschedule(change, now, timing);
      return;
    }
    this.applySchedule(change);
    this.setNextRun(this.nextRunFrom(this.rotatedAt ?? now, now, timing));
  }

  // A rotation that never ran keeps the run it was created with.
  reschedule(change: TScheduleChange, now: Date, timing: TRotationTiming) {
    if (change.rotationInterval === undefined && change.rotateAtUtc === undefined) return;
    this.applySchedule(change);
    if (this.rotatedAt) this.setNextRun(this.nextRunFrom(this.rotatedAt, now, timing));
  }

  recordSuccess(outcome: TRotationOutcome & { encryptedGeneratedCredentials: Buffer }) {
    this.activeSlot = this.inactiveIndex;
    this.encryptedGenerated = outcome.encryptedGeneratedCredentials;
    this.rotatedAt = outcome.now;
    this.mark("activeIndex", "encryptedGeneratedCredentials", "lastRotatedAt");
    this.recordAttempt(AppConnectionCredentialRotationStatus.Success, outcome);
    this.setMessage(null);
    this.setNextRun(
      outcome.isAutoRotationEnabled
        ? this.schedule.nextRunAfter(outcome.now, outcome.isManualRotation, outcome.timing)
        : null
    );
  }

  // Retries at the next slot. Without a message (the connection could not be read) the previous one stays.
  recordFailure(outcome: TRotationOutcome & { encryptedMessage?: Buffer }) {
    this.recordAttempt(AppConnectionCredentialRotationStatus.Failed, outcome);
    if (outcome.encryptedMessage) this.setMessage(outcome.encryptedMessage);
    this.setNextRun(
      outcome.isAutoRotationEnabled
        ? RotationSchedule.nextSlot(outcome.now, outcome.timing, this.schedule.rotateAtUtc)
        : null
    );
  }

  /** The store writes only these. */
  pendingChanges(): TCredentialRotationChanges {
    const record = this.toJSON();
    const changes: TCredentialRotationChanges = {};
    this.changedFields.forEach((field) => {
      Object.assign(changes, { [field]: record[field] });
    });
    return changes;
  }

  toJSON(): TCredentialRotationRecord {
    return {
      id: this.id,
      connectionId: this.connectionId,
      strategy: this.strategy,
      encryptedStrategyConfig: this.encryptedStrategyConfig,
      rotationInterval: this.schedule.interval,
      rotateAtUtc: this.schedule.rotateAtUtc,
      rotationStatus: this.status,
      lastRotationAttemptedAt: this.attemptedAt,
      lastRotatedAt: this.rotatedAt,
      encryptedLastRotationMessage: this.encryptedMessage,
      lastRotationJobId: this.jobId,
      nextRotationAt: this.nextRunAt,
      activeIndex: this.activeSlot,
      encryptedGeneratedCredentials: this.encryptedGenerated,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }

  // A failed rotation retries at the next slot whatever its last success was.
  private nextRunFrom(lastRotatedAt: Date, now: Date, timing: TRotationTiming) {
    if (this.status === AppConnectionCredentialRotationStatus.Failed) {
      return RotationSchedule.nextSlot(now, timing, this.schedule.rotateAtUtc);
    }
    return this.schedule.nextRunAfter(lastRotatedAt, false, timing);
  }

  private applySchedule(change: TScheduleChange) {
    this.schedule = this.schedule.with(change);
    if (change.rotationInterval !== undefined) this.mark("rotationInterval");
    if (change.rotateAtUtc !== undefined) this.mark("rotateAtUtc");
  }

  private recordAttempt(status: AppConnectionCredentialRotationStatus, { now, jobId }: TRotationOutcome) {
    this.status = status;
    this.attemptedAt = now;
    this.jobId = jobId;
    this.mark("rotationStatus", "lastRotationAttemptedAt", "lastRotationJobId");
  }

  private setMessage(message: Buffer | null) {
    this.encryptedMessage = message;
    this.mark("encryptedLastRotationMessage");
  }

  private setNextRun(nextRotationAt: Date | null) {
    this.nextRunAt = nextRotationAt;
    this.mark("nextRotationAt");
  }

  private mark(...fields: TChangedField[]) {
    fields.forEach((field) => this.changedFields.add(field));
  }
}
