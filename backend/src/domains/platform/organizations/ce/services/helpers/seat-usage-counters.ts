import { Meter, TUsageCounters } from "@app/domains/platform/license/ce/module";

import { TOrganizationsService } from "../organizations/service";

// The two seat meters, counted from org membership the same way as License's getSeatUsage. They move to User Accounts
// and Machine Identities when those own users and identities.
export const seatUsageCounters = (
  organizationsService: TOrganizationsService
): Pick<TUsageCounters, "identities" | "user_identities"> => ({
  identities: {
    meter: Meter.Identities,
    count: async (orgId) => {
      const { users, identities } = await organizationsService.countBillableOrgActors(orgId);
      return users + identities;
    },
    breakdown: async (orgId) => {
      const [{ users, identities }, rows] = await Promise.all([
        organizationsService.countBillableOrgActors(orgId),
        organizationsService.getBillableIdentityOwnershipBreakdown(orgId)
      ]);
      return { total: users + identities, users, rows };
    }
  },
  user_identities: {
    meter: Meter.UserIdentities,
    count: async (orgId) => (await organizationsService.countBillableOrgActors(orgId)).users,
    breakdown: async (orgId) => {
      const { users } = await organizationsService.countBillableOrgActors(orgId);
      return { total: users, users, rows: [] };
    }
  }
});
