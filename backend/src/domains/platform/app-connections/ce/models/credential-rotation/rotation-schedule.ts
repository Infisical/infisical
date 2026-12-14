export type TRotateAtUtc = { hours: number; minutes: number };

// Development mode runs rotations minutes apart, using rotateAtUtc.minutes as the second, so they can be watched.
export type TRotationTiming = { isDevelopmentMode: boolean; isTestMode: boolean };

const MIDNIGHT: TRotateAtUtc = { hours: 0, minutes: 0 };

export class RotationSchedule {
  private constructor(
    readonly interval: number,
    readonly rotateAtUtc: TRotateAtUtc
  ) {}

  static of(interval: number, rotateAtUtc: TRotateAtUtc) {
    return new RotationSchedule(interval, rotateAtUtc);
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
    return new RotationSchedule(change.rotationInterval ?? this.interval, change.rotateAtUtc ?? this.rotateAtUtc);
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
