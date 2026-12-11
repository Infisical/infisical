import { RuleViolationError } from "@app/domains/lib/errors";
import { Plan, PlanLimit } from "@app/domains/platform/license/ce/module";

// The seats a free plan leaves for invitations. Pending invitations hold a seat, so `held` counts every member,
// accepted or invited, and every machine identity.
export const InviteSeats = {
  assertRoom(plan: Plan, held: number, adding: number): void {
    if (adding <= 0 || !plan.exceeds(PlanLimit.Identities, held, adding)) return;
    const limit = plan.limit(PlanLimit.Identities) as number;
    const remaining = Math.max(0, limit - held);
    throw new RuleViolationError({
      name: "InviteUser",
      message:
        remaining === 0
          ? `Organizations on the free plan can have up to ${limit} members and machine identities, and pending invitations count toward that. This organization has none left. Revoke a pending invitation or upgrade your plan to add more.`
          : `Organizations on the free plan can have up to ${limit} members and machine identities, and pending invitations count toward that. This organization has ${remaining} left, so invite at most ${remaining} more people, revoke a pending invitation, or upgrade your plan to add more.`
    });
  },

  // Checked before anything is written, from the plan's billable usage, so an org already over its cap is refused
  // whatever it invites.
  assertNotFull(plan: Plan, identitiesUsed: number): void {
    if (!plan.isLimited(PlanLimit.Identities) || !plan.exceeds(PlanLimit.Identities, identitiesUsed)) return;
    throw new RuleViolationError({
      name: "InviteUser",
      message: "Failed to invite member due to member limit reached. Upgrade plan to invite more members."
    });
  }
};
