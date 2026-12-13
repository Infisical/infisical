import { RuleViolationError } from "@app/domains/lib/errors";

import { TIacPlanChanges } from "./iac-run";

export const IAC_PLAN_MAX_BYTES = 64 * 1024 * 1024;

type TRawPlan = { resource_changes?: { change?: { actions?: string[] } }[] };

// The engine's `show -json` of a saved plan, read only for the counts the run shows.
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
}
