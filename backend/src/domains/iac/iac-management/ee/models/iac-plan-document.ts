import { RuleViolationError } from "@app/domains/lib/errors";

import { assertEngineDocumentDensity } from "./helpers/json-density";
import { createEscapedTextMasker, maskSecretsInValue } from "./helpers/secret-masking";
import {
  IAC_PLAN_REVIEW_MAX_OUTPUT_CHANGES,
  IAC_PLAN_REVIEW_MAX_RESOURCE_CHANGES,
  IAC_PLAN_REVIEW_VALUE_BUDGET_CHARS,
  IacPlanReview,
  TIacReviewableOutputChange,
  TIacReviewableResourceChange
} from "./iac-plan-review";
import { TIacPlanChanges } from "./iac-run";
import { IAC_STATE_MAX_RESOURCES } from "./iac-state-document";

export const IAC_PLAN_MAX_BYTES = 64 * 1024 * 1024;

type TRawChange = {
  actions?: string[];
  before?: unknown;
  after?: unknown;
  after_unknown?: unknown;
  before_sensitive?: unknown;
  after_sensitive?: unknown;
  importing?: unknown;
  replace_paths?: unknown;
};
type TRawPlan = {
  resource_changes?: {
    address?: string;
    mode?: string;
    deposed?: string;
    previous_address?: string;
    type?: string;
    provider_name?: string;
    action_reason?: unknown;
    change?: TRawChange;
  }[];
  output_changes?: Record<string, TRawChange>;
};

export const IAC_REDACTED_VALUE = "(sensitive value)";

// The engine's reason codes are short snake_case words; anything else is not shown to a reviewer.
const ACTION_REASON_PATTERN = /^[a-z_]{1,64}$/;
const MAX_REPLACE_PATHS = 50;
const MAX_REPLACE_PATH_STEPS = 16;

const toActionReason = (reason: unknown) =>
  typeof reason === "string" && ACTION_REASON_PATTERN.test(reason) ? reason : undefined;

// Each path is the attribute, then the keys and indexes into it, that forces the replacement.
const toReplacePaths = (paths: unknown): (string | number)[][] | undefined => {
  if (!Array.isArray(paths)) return undefined;
  const kept = paths
    .filter((path): path is unknown[] => Array.isArray(path) && path.length > 0)
    .slice(0, MAX_REPLACE_PATHS)
    .map((path) =>
      path
        .slice(0, MAX_REPLACE_PATH_STEPS)
        .filter((step): step is string | number => typeof step === "string" || typeof step === "number")
    );
  return kept.length ? kept : undefined;
};

// A step below a value the engine marked sensitive is a key or an index inside that value, so the path ends at it.
const withoutSensitiveSteps = (path: (string | number)[], marks: unknown[]) => {
  let cursors = marks;
  const kept: (string | number)[] = [];
  for (const step of path) {
    kept.push(step);
    cursors = cursors.map((mark) =>
      mark && typeof mark === "object" ? (mark as Record<string | number, unknown>)[step] : undefined
    );
    if (cursors.some((mark) => mark === true)) break;
  }
  return kept;
};

// `marks` mirrors the shape of `value`, with `true` wherever the engine marked a value sensitive.
const redact = (value: unknown, marks: unknown): unknown => {
  if (marks === true) return value === null || value === undefined ? value : IAC_REDACTED_VALUE;
  if (Array.isArray(value) && Array.isArray(marks)) return value.map((item, index) => redact(item, marks[index]));
  if (value && marks && typeof value === "object" && typeof marks === "object" && !Array.isArray(value)) {
    const marked = marks as Record<string, unknown>;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item, marked[key])]));
  }
  return value;
};

// The engine's `show -json` of a saved plan. The stored document holds sensitive values, the prior state and the
// variables in clear text, so nothing outside a run reads it whole.
export class IacPlanDocument {
  private constructor(private readonly plan: TRawPlan) {}

  static parse(raw: Buffer): IacPlanDocument {
    assertEngineDocumentDensity(raw, "plan");
    let plan: unknown;
    try {
      plan = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new RuleViolationError({ message: "The plan is not valid JSON" });
    }
    if (typeof plan !== "object" || plan === null || Array.isArray(plan)) {
      throw new RuleViolationError({ message: "The plan is not a plan document" });
    }
    return new IacPlanDocument(plan as TRawPlan);
  }

  // Refused before the apply rather than when it writes state, when the infrastructure would already exist. Count and
  // for_each must be known when planning, so the count is exact: every managed instance the plan keeps, which leaves
  // out data sources, deposed objects (always destroyed) and what it deletes or forgets.
  assertWithinStateLimit(): void {
    let resourceCount = 0;
    for (const resource of this.plan.resource_changes ?? []) {
      const actions = resource.change?.actions ?? [];
      const removed = actions.length === 1 && (actions[0] === "delete" || actions[0] === "forget");
      if (resource.mode === "managed" && !resource.deposed && !removed) resourceCount += 1;
    }
    if (resourceCount > IAC_STATE_MAX_RESOURCES) {
      throw new RuleViolationError({
        message: `This plan would leave ${resourceCount.toLocaleString("en-US")} resources in the project's state, more than the ${IAC_STATE_MAX_RESOURCES.toLocaleString("en-US")} a project can hold. Split the configuration across smaller projects.`
      });
    }
  }

  // A replacement is ["delete","create"] or ["create","delete"]: one resource destroyed and one added.
  get changes(): TIacPlanChanges {
    const changes = { add: 0, change: 0, destroy: 0 };
    for (const resource of this.plan.resource_changes ?? []) {
      const actions = resource.change?.actions ?? [];
      if (actions.includes("create")) changes.add += 1;
      if (actions.includes("update")) changes.change += 1;
      if (actions.includes("delete")) changes.destroy += 1;
    }
    return changes;
  }

  // An apply can be needed with no resource to add, change or destroy: an output changed, or a resource was moved,
  // imported or forgotten, all of which only an apply writes to state.
  get needsApply(): boolean {
    const { add, change, destroy } = this.changes;
    if (add + change + destroy > 0) return true;
    const isChange = (actions: string[] | undefined) => (actions ?? []).some((action) => action !== "no-op");
    return (
      Object.values(this.plan.output_changes ?? {}).some((output) => isChange(output?.actions)) ||
      (this.plan.resource_changes ?? []).some(
        (resource) =>
          Boolean(resource.previous_address) ||
          Boolean(resource.change?.importing) ||
          (resource.change?.actions ?? []).includes("forget")
      )
    );
  }

  // What a reviewer is shown, with values the engine marked sensitive replaced and, since the engine marks a value only
  // when the configuration declared its variable sensitive, `secrets` (the project's sensitive variable values) masked
  // wherever they appear, keys and addresses included, the way the run log is masked on the gateway. Nothing else of
  // the plan is kept. Unchanged resources are left out before the review's limit is applied, so a large project's
  // changes are never pushed out by resources the plan leaves alone; changes past the limit are counted in
  // `resourceChangesOmitted`, and once their values pass IAC_PLAN_REVIEW_VALUE_BUDGET_CHARS the rest are listed without
  // values, so the stored review stays small whatever the plan holds.
  review(secrets: string[]): IacPlanReview {
    const mask = (value: unknown) => maskSecretsInValue(value, secrets, IAC_REDACTED_VALUE);
    const maskText = createEscapedTextMasker(secrets, IAC_REDACTED_VALUE);
    let budget = IAC_PLAN_REVIEW_VALUE_BUDGET_CHARS;
    // Null once the budget is spent, without redacting or masking values that will not be kept.
    const reviewValues = (change: TRawChange) => {
      if (budget <= 0) return null;
      const values = {
        before: mask(redact(change.before ?? null, change.before_sensitive)),
        after: mask(redact(change.after ?? null, change.after_sensitive))
      };
      budget -= JSON.stringify(values).length;
      return budget >= 0 ? values : null;
    };

    const resourceChanges: TIacReviewableResourceChange[] = [];
    let resourceChangesOmitted = 0;
    for (const resource of this.plan.resource_changes ?? []) {
      const change = resource.change ?? {};
      const actions = change.actions ?? [];
      const isChange =
        actions.some((action) => action !== "no-op") || Boolean(resource.previous_address) || Boolean(change.importing);
      if (isChange) {
        if (resourceChanges.length >= IAC_PLAN_REVIEW_MAX_RESOURCE_CHANGES) {
          resourceChangesOmitted += 1;
        } else {
          const values = reviewValues(change);
          resourceChanges.push({
            address: maskText(resource.address ?? ""),
            previous_address: resource.previous_address === undefined ? undefined : maskText(resource.previous_address),
            type: resource.type ?? "",
            provider_name: resource.provider_name,
            // Only that it is an import: the import's id can be a credential-bearing address.
            importing: Boolean(change.importing),
            action_reason: toActionReason(resource.action_reason),
            // Map keys can hold a secret the same way values do.
            replace_paths: values
              ? (mask(
                  toReplacePaths(change.replace_paths)?.map((path) =>
                    withoutSensitiveSteps(path, [change.before_sensitive, change.after_sensitive])
                  )
                ) as (string | number)[][] | undefined)
              : undefined,
            ...(values ? {} : { values_omitted: true as const }),
            change: {
              actions,
              before: values?.before ?? null,
              after: values?.after ?? null,
              // The marks mirror the values' keys, so they are masked the same way to keep matching them.
              after_unknown: values ? mask(change.after_unknown) : null,
              before_sensitive: values ? mask(change.before_sensitive) : null,
              after_sensitive: values ? mask(change.after_sensitive) : null
            }
          });
        }
      }
    }

    // Unchanged outputs are left out.
    const outputChanges: TIacReviewableOutputChange[] = [];
    for (const [name, change] of Object.entries(this.plan.output_changes ?? {})) {
      if (outputChanges.length >= IAC_PLAN_REVIEW_MAX_OUTPUT_CHANGES) break;
      const actions = change?.actions ?? [];
      if (actions.some((action) => action !== "no-op")) {
        const values = reviewValues(change ?? {});
        outputChanges.push({
          name,
          actions,
          before: values?.before ?? null,
          after: values?.after ?? null,
          after_unknown: change.after_unknown === true,
          sensitive: change.before_sensitive === true || change.after_sensitive === true
        });
      }
    }

    return IacPlanReview.create({
      changes: this.changes,
      needsApply: this.needsApply,
      resourceChanges,
      resourceChangesOmitted,
      outputChanges
    });
  }
}
