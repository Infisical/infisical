import type { TReadOptions } from "@app/domains/lib/data-access";

export type TPamAccountStore = {
  // Any project's accounts: the caller passes folders of one project.
  listIdsInFolders(folderIds: string[], options?: TReadOptions): Promise<string[]>;
};

export type TPamInstanceCounts = {
  pamResources: number;
  pamAccounts: number;
  pamAccountTypeBreakdown: Record<string, number>;
};

export type TPamInstanceCountStore = {
  getInstanceCounts(options?: TReadOptions): Promise<TPamInstanceCounts>;
};

export type TPamRootOrgUsage = {
  rootOrgId: string;
  accounts: number;
  accountsByType: Record<string, number>;
  rotatingAccounts: number;
  accountsWithSessionsLast30Days: number;
  usersWithSessionsLast30Days: number;
  identitiesWithSessionsLast30Days: number;
};

export type TPamOrgUsageStore = {
  // Only root orgs with at least one account, and only the account types each holds.
  getUsageByRootOrg(options?: TReadOptions): Promise<TPamRootOrgUsage[]>;
};
