import { ProjectType } from "@app/db/schemas";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import { PamAccountType } from "@app/ee/services/pam/pam-enums";

import type { TPamOrgUsageStore, TPamRootOrgUsage } from "../dependencies";

const MEMBER_COUNT_CONCURRENCY = 5;

export type TPamOrgUsage = Omit<TPamRootOrgUsage, "accountsByType"> & {
  accountsByType: Record<PamAccountType, number>;
  memberUsers: number;
  memberIdentities: number;
};

export type TPamOrgUsageService = {
  getUsageByRootOrg(): Promise<TPamOrgUsage[]>;
  getEmptyUsage(): Omit<TPamOrgUsage, "rootOrgId">;
};

const zeroAccountsByType = () =>
  Object.fromEntries(Object.values(PamAccountType).map((type) => [type, 0])) as Record<PamAccountType, number>;

export const emptyPamOrgUsage = (): Omit<TPamOrgUsage, "rootOrgId"> => ({
  accounts: 0,
  accountsByType: zeroAccountsByType(),
  rotatingAccounts: 0,
  accountsWithSessionsLast30Days: 0,
  usersWithSessionsLast30Days: 0,
  identitiesWithSessionsLast30Days: 0,
  memberUsers: 0,
  memberIdentities: 0
});

export class PamOrgUsageService implements TPamOrgUsageService {
  constructor(
    private readonly pamOrgUsageStore: TPamOrgUsageStore,
    private readonly projectsService: TProjectsService
  ) {}

  async getUsageByRootOrg(): Promise<TPamOrgUsage[]> {
    const usage = await this.pamOrgUsageStore.getUsageByRootOrg();
    const result: TPamOrgUsage[] = [];

    for (let i = 0; i < usage.length; i += MEMBER_COUNT_CONCURRENCY) {
      const chunk = usage.slice(i, i + MEMBER_COUNT_CONCURRENCY);
      // Counted the way PAM bills identities (pam_identities): direct and group members, sub-orgs included.
      // eslint-disable-next-line no-await-in-loop
      const counted = await Promise.all(
        chunk.map(async (row) => {
          const members = await this.projectsService.countProjectIdentitiesByKind(ProjectType.PAM, row.rootOrgId);
          return {
            ...row,
            accountsByType: { ...zeroAccountsByType(), ...row.accountsByType },
            memberUsers: members.users,
            memberIdentities: members.identities
          };
        })
      );
      result.push(...counted);
    }

    return result;
  }

  // eslint-disable-next-line class-methods-use-this
  getEmptyUsage(): Omit<TPamOrgUsage, "rootOrgId"> {
    return emptyPamOrgUsage();
  }
}
