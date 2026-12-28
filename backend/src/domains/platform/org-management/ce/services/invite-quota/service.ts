import { Plan, TLicenseService } from "@app/domains/platform/license/ce/module";
import { logger } from "@app/lib/logger";

import { InviteQuota } from "../../models/invite-quota";
import { TInviteQuotaCache } from "../dependencies";

export type TInviteQuotaConfig = { isCloud: boolean };

export type TInviteReservation = { release(count?: number): Promise<void> };

export const noInviteReservation: TInviteReservation = { release: async () => {} };

// The free cloud plan's daily invitation quota, shared by inviting and resending.
export type TInviteQuotaService = {
  // A free cloud plan; invitations on any other plan are not counted.
  findFreePlan(orgId: string): Promise<Plan | null>;
  // Counts the invitations against today's quota, refusing past it. Release what wasn't sent.
  reserve(orgId: string, count: number): Promise<TInviteReservation>;
};

export class InviteQuotaService implements TInviteQuotaService {
  constructor(
    private readonly licenseService: TLicenseService,
    private readonly inviteQuotaCache: TInviteQuotaCache,
    private readonly config: TInviteQuotaConfig
  ) {}

  async findFreePlan(orgId: string): Promise<Plan | null> {
    if (!this.config.isCloud) return null;
    const plan = await this.licenseService.getPlan(orgId);
    return plan.isPaid ? null : plan;
  }

  async reserve(orgId: string, count: number): Promise<TInviteReservation> {
    if (count <= 0) return noInviteReservation;
    const quota = InviteQuota.today(orgId);
    if (await this.inviteQuotaCache.reserve(quota, count)) {
      return {
        release: async (released = count) => {
          if (released <= 0) return;
          try {
            await this.inviteQuotaCache.release(quota, Math.min(released, count));
          } catch (error) {
            logger.error(
              error,
              `orgInviteQuota: failed to release invite reservation [orgId=${orgId}] [day=${quota.day}]`
            );
          }
        }
      };
    }
    const used = await this.inviteQuotaCache.findUsed(quota);
    logger.warn(
      `orgInviteQuota: free plan organization reached its daily invite limit [orgId=${orgId}] [day=${quota.day}] [requested=${count}] [used=${used}]`
    );
    throw InviteQuota.exceeded(used);
  }
}
