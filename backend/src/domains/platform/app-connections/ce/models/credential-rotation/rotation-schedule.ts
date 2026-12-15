import { RuleViolationError } from "@app/domains/lib/errors";

export type TRotateAtUtc = { hours: number; minutes: number };

// Development mode runs rotations minutes apart, using rotateAtUtc.minutes as the second, so they can be watched.
export type TRotationTiming = { isDevelopmentMode: boolean; isTestMode: boolean };

const MIDNIGHT: TRotateAtUtc = { hours: 0, minutes: 0 };

const MAX_INTERVAL_DAYS = 365;

const isWholeIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

export class RotationSchedule {
  private constructor(
    readonly interval: number,
    readonly rotateAtUtc: TRotateAtUtc
  ) {}

  static of(interval: number, rotateAtUtc: TRotateAtUtc) {
    if (!isWholeIn(interval, 1, MAX_INTERVAL_DAYS)) {
      throw new RuleViolationError({
        message: `Rotation interval must be a whole number of days from 1 to ${MAX_INTERVAL_DAYS}`
      });
    }
    if (!RotationSchedule.parseRotateAtUtc(rotateAtUtc)) {
      throw new RuleViolationError({
        message: "Rotation time must be an hour from 0 to 23 and a minute from 0 to 59, in UTC"
      });
    }
    return new RotationSchedule(interval, rotateAtUtc);
  }

  static restore(interval: number, rotateAtUtc: TRotateAtUtc) {
    return new RotationSchedule(interval, rotateAtUtc);
  }

  /** The stored time of day, or null when it isn't one. */
  static parseRotateAtUtc(value: unknown): TRotateAtUtc | null {
    if (typeof value !== "object" || value === null) return null;
    const { hours, minutes } = value as Record<string, unknown>;
    return isWholeIn(hours, 0, 23) && isWholeIn(minutes, 0, 59) ? { hours, minutes } : null;
  }

  // The next daily slot after now. A failed rotation retries there, and the worker queues everything due by it.
  static nextSlot(now: Date, timing: TRotationTiming, rotateAtUtc: TRotateAtUtc = MIDNIGHT) {
    if (timing.isDevelopmentMode) {
      if (timing.isTestMode) return new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
      return new Date(
        Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate(),
          now.getUTCHours(),
          now.getUTCMinutes() + 1,
          rotateAtUtc.minutes,
          0
        )
      );
    }
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, rotateAtUtc.hours, rotateAtUtc.minutes)
    );
  }

  with(change: { rotationInterval?: number; rotateAtUtc?: TRotateAtUtc }) {
    return RotationSchedule.of(change.rotationInterval ?? this.interval, change.rotateAtUtc ?? this.rotateAtUtc);
  }

  // A manual rotation made after that day's slot already used it, so the next run skips a day (a minute in
  // development mode).
  nextRunAfter(lastRotatedAt: Date, isManual: boolean, timing: TRotationTiming) {
    const { hours, minutes } = this.rotateAtUtc;

    if (timing.isDevelopmentMode) {
      const next = new Date(lastRotatedAt.getTime() + this.interval * 60 * 1000);
      next.setUTCSeconds(minutes);
      next.setUTCMilliseconds(0);
      if (isManual && lastRotatedAt.getUTCSeconds() >= minutes) next.setUTCMinutes(next.getUTCMinutes() + 1);
      return next;
    }

    const next = new Date(lastRotatedAt);
    next.setUTCHours(hours, minutes, 0, 0);
    const isPastSlot =
      lastRotatedAt.getUTCHours() > hours ||
      (lastRotatedAt.getUTCHours() === hours && lastRotatedAt.getUTCMinutes() >= minutes);
    next.setUTCDate(next.getUTCDate() + this.interval + (isManual && isPastSlot ? 1 : 0));
    return next;
  }
}
