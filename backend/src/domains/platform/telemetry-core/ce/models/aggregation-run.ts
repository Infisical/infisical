import { ExternalSystemError } from "@app/domains/lib/errors";

import type { AggregationRange } from "./aggregation-range";

// Refusals in a row, with nothing delivered in between, after which PostHog is taken to be down.
const REFUSALS_BEFORE_HALT = 3;

// How far past the deadline an upload may still finish. Has to stay under the cron's margin before its next fire, or
// the next run starts on a shard this one is still publishing.
const FLUSH_GRACE_MS = 10 * 1000;

export type TRefusedRange = {
  range: AggregationRange;
  eventCount: number;
  // PostHog rejected it in a way no retry can fix.
  isPermanent: boolean;
};

// One pass over every shard: what it delivered, what PostHog refused, and whether it may keep going.
export class AggregationRun {
  private readonly refusedRanges: TRefusedRange[] = [];

  private readonly refreshedOrgIds = new Set<string>();

  private timedOutRanges = 0;

  private deliveredRanges = 0;

  private refusalsSinceDelivery = 0;

  private undrainedShards = 0;

  private halted = false;

  private constructor(private readonly deadlineAt: number) {}

  static create({ deadlineAt = Number.POSITIVE_INFINITY }: { deadlineAt?: number } = {}): AggregationRun {
    return new AggregationRun(deadlineAt);
  }

  // Infinity for a run with no deadline.
  get flushBy(): number {
    return this.deadlineAt + FLUSH_GRACE_MS;
  }

  get shardsLeftUndrained(): number {
    return this.undrainedShards;
  }

  canStartRange(now: number): boolean {
    return !this.halted && now < this.deadlineAt;
  }

  // True the first time an org is seen in this run.
  claimGroupRefresh(organizationId: string): boolean {
    if (this.refreshedOrgIds.has(organizationId)) return false;
    this.refreshedOrgIds.add(organizationId);
    return true;
  }

  recordUndrainedShard(): void {
    this.undrainedShards += 1;
  }

  recordDelivered(): void {
    this.deliveredRanges += 1;
    this.refusalsSinceDelivery = 0;
  }

  recordTimedOut(): void {
    this.timedOutRanges += 1;
  }

  // Returns true when this refusal is the one that halts the run.
  recordRefused(refused: TRefusedRange): boolean {
    this.refusedRanges.push(refused);
    this.refusalsSinceDelivery += 1;
    if (this.halted || this.refusalsSinceDelivery < REFUSALS_BEFORE_HALT) return false;
    this.halted = true;
    return true;
  }

  // Ranges to blame for their own refusal: PostHog was up, since it took others, and rejected these as invalid. An
  // outage or a flaky PostHog never counts against a range.
  rejectedAsInvalid(): TRefusedRange[] {
    return this.deliveredRanges > 0 ? this.refusedRanges.filter(({ isPermanent }) => isPermanent) : [];
  }

  // Throws when a range was not delivered, so the cron retries.
  assertPublished(): void {
    if (this.refusedRanges.length === 0 && this.timedOutRanges === 0) return;
    const cause = this.halted
      ? "PostHog refused several batches in a row, so the run stopped early"
      : "PostHog did not accept or confirm some batches";
    throw new ExternalSystemError({
      message: `Product analytics aggregation could not publish every shard: ${cause} [refused=${this.refusedRanges.length}] [timedOut=${this.timedOutRanges}] [delivered=${this.deliveredRanges}] [shardsLeftUndrained=${this.undrainedShards}]. The events stay buffered and are published by a later run, unless they first age past the retention window`
    });
  }
}
