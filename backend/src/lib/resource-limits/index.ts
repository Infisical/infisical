import { Knex } from "knex";

import { Plan, ResourceLimit, ResourceLimits, TLicenseService } from "@app/domains/platform/license/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";

export { ResourceLimit };

export type TResourceLimits = {
  max: (limit: ResourceLimit) => number | null;
  // `describe` receives the cap and returns the whole message, so each call site can name the resource and the
  // way out in its own words.
  assertWithin: (args: {
    limit: ResourceLimit;
    used: number;
    adding?: number;
    describe: (max: number) => string;
  }) => void;
};

const resourceLimitsFromPlan = (plan: Plan | null): TResourceLimits => {
  const limits = plan ? ResourceLimits.fromPlan(plan) : ResourceLimits.none();
  return {
    max: (limit) => limits.max(limit),
    assertWithin: ({ limit, used, adding = 1, describe }) => {
      const cap = limits.exceededCap(limit, used, adding);
      if (cap !== null) {
        throw new BadRequestError({
          name: "ResourceLimitExceeded",
          message: describe(cap),
          details: { limit, max: cap, used, adding }
        });
      }
    }
  };
};

export const NO_RESOURCE_LIMITS = resourceLimitsFromPlan(null);

export const resourceLimitsForPlan = (plan: Plan): TResourceLimits =>
  getConfig().isCloud ? resourceLimitsFromPlan(plan) : NO_RESOURCE_LIMITS;

export const getResourceLimits = async (
  licenseService: Pick<TLicenseService, "getPlan">,
  orgId: string
): Promise<TResourceLimits> => {
  if (!getConfig().isCloud) return NO_RESOURCE_LIMITS;
  return resourceLimitsFromPlan(await licenseService.getPlan(orgId));
};

export const countOnPrimary = (
  dal: { transaction: <T>(cb: (tx: Knex) => Promise<T>) => Promise<T> },
  count: (tx: Knex) => Promise<number>
) => dal.transaction(count);
