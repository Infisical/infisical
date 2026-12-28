import { QuotaExceededError, RuleViolationError } from "@app/domains/lib/errors";

const MAX_NEW_MEMBERS_PER_INVITE = 10;
const FREE_ORG_DAILY_INVITE_LIMIT = 50;

// The invitations a free cloud org may send in one UTC day, counted per org and day.
export class InviteQuota {
  static readonly dailyLimit = FREE_ORG_DAILY_INVITE_LIMIT;

  static readonly maxNewMembersPerInvite = MAX_NEW_MEMBERS_PER_INVITE;

  private constructor(
    readonly orgId: string,
    readonly day: string
  ) {}

  static today(orgId: string, now: Date = new Date()): InviteQuota {
    return new InviteQuota(orgId, now.toISOString().slice(0, 10));
  }

  // A root org invites at most this many people who aren't members yet at once, whatever its plan.
  static assertInviteSize(newMembers: number): void {
    if (newMembers <= MAX_NEW_MEMBERS_PER_INVITE) return;
    throw new RuleViolationError({
      name: "InviteUser",
      message: `You can invite up to ${MAX_NEW_MEMBERS_PER_INVITE} new members at a time.`
    });
  }

  static exceeded(used: number): QuotaExceededError {
    const remaining = Math.max(0, FREE_ORG_DAILY_INVITE_LIMIT - used);
    return new QuotaExceededError({
      message:
        remaining === 0
          ? `Organizations on the free plan can send up to ${FREE_ORG_DAILY_INVITE_LIMIT} invitations per day, and this organization has sent all of today's. Try again after 00:00 UTC, or upgrade your plan to remove the limit.`
          : `Organizations on the free plan can send up to ${FREE_ORG_DAILY_INVITE_LIMIT} invitations per day. This organization has ${remaining} left today, so invite at most ${remaining} more people, or upgrade your plan to remove the limit.`
    });
  }
}
