import { RuleViolationError } from "@app/domains/lib/errors";

import { TIacPlanChanges } from "./iac-run";

export const IAC_PLAN_MAX_BYTES = 64 * 1024 * 1024;

type TRawChange = {
  actions?: string[];
  before?: unknown;
  after?: unknown;
  after_unknown?: unknown;
  before_sensitive?: unknown;
  after_sensitive?: unknown;
  importing?: unknown;
};
type TRawPlan = {
  resource_changes?: {
    address?: string;
    previous_address?: string;
    type?: string;
    provider_name?: string;
    change?: TRawChange;
  }[];
  output_changes?: Record<string, TRawChange>;
};

export const IAC_REDACTED_VALUE = "(sensitive value)";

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

  // What a reviewer is shown: each resource's change with sensitive values replaced, and nothing else of the plan.
  get reviewableChanges() {
    return (this.plan.resource_changes ?? []).map((resource) => {
      const change = resource.change ?? {};
      return {
        address: resource.address ?? "",
        previous_address: resource.previous_address,
        type: resource.type ?? "",
        provider_name: resource.provider_name,
        // Only that it is an import: the import's id can be a credential-bearing address.
        importing: Boolean(change.importing),
        change: {
          actions: change.actions ?? [],
          before: redact(change.before ?? null, change.before_sensitive),
          after: redact(change.after ?? null, change.after_sensitive),
          after_unknown: change.after_unknown,
          before_sensitive: change.before_sensitive,
          after_sensitive: change.after_sensitive
        }
      };
    });
  }

  // Outputs an apply would write, with sensitive values replaced. Unchanged outputs are left out.
  get reviewableOutputChanges() {
    return Object.entries(this.plan.output_changes ?? {}).flatMap(([name, change]) => {
      const actions = change?.actions ?? [];
      if (!actions.some((action) => action !== "no-op")) return [];
      return [
        {
          name,
          actions,
          before: redact(change.before ?? null, change.before_sensitive),
          after: redact(change.after ?? null, change.after_sensitive),
          after_unknown: change.after_unknown === true,
          sensitive: change.before_sensitive === true || change.after_sensitive === true
        }
      ];
    });
  }
}
