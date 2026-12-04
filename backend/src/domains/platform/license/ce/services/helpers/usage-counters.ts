import { Meter } from "../../models/meter";
import { SeatUsage } from "../../models/seat-usage";
import { TLicenseOrgDirectory, TUsageCounter } from "../dependencies";

// Counted with SeatUsage's rule, so the billed seat count and getSeatUsage agree.
export const seatUsageCounters = (
  orgDirectory: TLicenseOrgDirectory
): [TUsageCounter<"identities">, TUsageCounter<"user_identities">] => [
  {
    meter: Meter.Identities,
    count: async (orgId) =>
      SeatUsage.fromBillableActors(await orgDirectory.countBillableOrgActors(orgId)).identitiesUsed,
    breakdown: async (orgId) => {
      const [actors, rows] = await Promise.all([
        orgDirectory.countBillableOrgActors(orgId),
        orgDirectory.getBillableIdentityOwnershipBreakdown(orgId)
      ]);
      const seats = SeatUsage.fromBillableActors(actors);
      return { total: seats.identitiesUsed, users: seats.membersUsed, rows };
    }
  },
  {
    meter: Meter.UserIdentities,
    count: async (orgId) => SeatUsage.fromBillableActors(await orgDirectory.countBillableOrgActors(orgId)).membersUsed,
    breakdown: async (orgId) => {
      const { membersUsed } = SeatUsage.fromBillableActors(await orgDirectory.countBillableOrgActors(orgId));
      return { total: membersUsed, users: membersUsed, rows: [] };
    }
  }
];
