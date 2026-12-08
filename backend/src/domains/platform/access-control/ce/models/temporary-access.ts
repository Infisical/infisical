import msFn, { StringValue } from "ms";

import { RuleViolationError } from "@app/domains/lib/errors";

export type TTemporaryAccessRecord = {
  isTemporary?: boolean | null;
  temporaryAccessEndTime?: Date | string | null;
};

// Permanent access always applies, temporary applies until its end time. Temporary with no end time never applies.
export class TemporaryAccess {
  private constructor(
    private readonly isTemporary: boolean,
    private readonly endsAt: Date | null
  ) {}

  // End time can be a string because the cache hands it back serialized.
  static restore({ isTemporary, temporaryAccessEndTime }: TTemporaryAccessRecord): TemporaryAccess {
    return new TemporaryAccess(Boolean(isTemporary), temporaryAccessEndTime ? new Date(temporaryAccessEndTime) : null);
  }

  // Time-bound access lasts the range ("1h", "7d") from the start time. Refuses, with the caller's message, a missing
  // or unparseable start or range, which would otherwise store an invalid end time.
  static window(
    {
      temporaryRange,
      temporaryAccessStartTime
    }: { temporaryRange?: string | null; temporaryAccessStartTime?: string | Date | null },
    refusal: string
  ): { range: string; startsAt: Date; endsAt: Date } {
    const rangeMs = temporaryRange ? msFn(temporaryRange as StringValue) : undefined;
    const startsAt = temporaryAccessStartTime ? new Date(temporaryAccessStartTime) : null;
    if (
      !temporaryRange ||
      !startsAt ||
      Number.isNaN(startsAt.getTime()) ||
      typeof rangeMs !== "number" ||
      Number.isNaN(rangeMs)
    ) {
      throw new RuleViolationError({ message: refusal });
    }
    return { range: temporaryRange, startsAt, endsAt: new Date(startsAt.getTime() + rangeMs) };
  }

  isActive(now: Date = new Date()): boolean {
    if (!this.isTemporary) return true;
    return Boolean(this.endsAt && now < this.endsAt);
  }
}
