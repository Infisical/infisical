import { z } from "zod";

import { TIacPlanChanges } from "./iac-run";

export const IAC_PLAN_REVIEW_MAX_RESOURCE_CHANGES = 5_000;
export const IAC_PLAN_REVIEW_MAX_OUTPUT_CHANGES = 500;
// Before and after values of every listed change, together. Past it a change is listed without them.
export const IAC_PLAN_REVIEW_VALUE_BUDGET_CHARS = 4 * 1024 * 1024;

export type TIacReviewableResourceChange = {
  address: string;
  previous_address?: string;
  type: string;
  provider_name?: string;
  importing: boolean;
  // Why the engine chose the action, e.g. "delete_because_no_resource_config". Absent for a plain create or update.
  action_reason?: string;
  // The attribute paths that force a replacement.
  replace_paths?: (string | number)[][];
  // Set when the change is listed without its values because the plan's values passed the review's size.
  values_omitted?: true;
  change: {
    actions: string[];
    before: unknown;
    after: unknown;
    after_unknown: unknown;
    before_sensitive: unknown;
    after_sensitive: unknown;
  };
};

export type TIacReviewableOutputChange = {
  name: string;
  actions: string[];
  before: unknown;
  after: unknown;
  after_unknown: boolean;
  sensitive: boolean;
};

type TIacPlanReviewRecord = {
  changes: TIacPlanChanges;
  needsApply: boolean;
  resourceChanges: TIacReviewableResourceChange[];
  // Changes past IAC_PLAN_REVIEW_MAX_RESOURCE_CHANGES, which the review counts but does not list.
  resourceChangesOmitted: number;
  outputChanges: TIacReviewableOutputChange[];
};

const StoredReviewSchema = z.object({
  changes: z.object({ add: z.number(), change: z.number(), destroy: z.number() }),
  needsApply: z.boolean(),
  resourceChanges: z.unknown().array(),
  // Reviews stored before this was recorded listed unchanged resources too and counted nothing past the limit.
  resourceChangesOmitted: z.number().default(0),
  outputChanges: z.unknown().array()
});

// What a run keeps of its plan: the counts, whether an apply is needed, and each change as a reviewer is shown it, with
// sensitive values already replaced. Built once when the plan is uploaded; the full plan document, which holds the
// prior state, the variables and the configuration in clear text, is not kept.
export class IacPlanReview {
  private constructor(private readonly record: TIacPlanReviewRecord) {}

  static create(record: TIacPlanReviewRecord): IacPlanReview {
    return new IacPlanReview({
      ...record,
      resourceChanges: record.resourceChanges.slice(0, IAC_PLAN_REVIEW_MAX_RESOURCE_CHANGES),
      outputChanges: record.outputChanges.slice(0, IAC_PLAN_REVIEW_MAX_OUTPUT_CHANGES)
    });
  }

  static parse(raw: Buffer): IacPlanReview {
    return new IacPlanReview(StoredReviewSchema.parse(JSON.parse(raw.toString("utf8"))) as TIacPlanReviewRecord);
  }

  get changes(): TIacPlanChanges {
    return this.record.changes;
  }

  get needsApply(): boolean {
    return this.record.needsApply;
  }

  get resourceChanges(): TIacReviewableResourceChange[] {
    return this.record.resourceChanges;
  }

  get resourceChangesOmitted(): number {
    return this.record.resourceChangesOmitted;
  }

  get outputChanges(): TIacReviewableOutputChange[] {
    return this.record.outputChanges;
  }

  serialize(): Buffer {
    return Buffer.from(JSON.stringify(this.record), "utf8");
  }
}
