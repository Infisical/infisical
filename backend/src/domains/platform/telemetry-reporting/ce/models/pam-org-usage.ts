export type TPamUsageCounts = {
  accounts: number;
  // Every account type, zero included, so a type an org stops using doesn't keep its last count in PostHog.
  accountsByType: Record<string, number>;
  rotatingAccounts: number;
  accountsWithSessionsLast30Days: number;
  usersWithSessionsLast30Days: number;
  identitiesWithSessionsLast30Days: number;
  memberUsers: number;
  memberIdentities: number;
};

export class PamOrgUsage {
  private constructor(private readonly counts: TPamUsageCounts) {}

  static from(counts: TPamUsageCounts): PamOrgUsage {
    return new PamOrgUsage(counts);
  }

  toGroupProperties(countedAt: Date): Record<string, unknown> {
    return {
      pam_accounts: this.counts.accounts,
      ...Object.fromEntries(
        Object.entries(this.counts.accountsByType).map(([type, count]) => [
          `pam_accounts_${type.replaceAll("-", "_")}`,
          count
        ])
      ),
      pam_accounts_rotating: this.counts.rotatingAccounts,
      pam_accounts_with_sessions_30d: this.counts.accountsWithSessionsLast30Days,
      pam_member_users: this.counts.memberUsers,
      pam_member_identities: this.counts.memberIdentities,
      pam_users_with_sessions_30d: this.counts.usersWithSessionsLast30Days,
      pam_identities_with_sessions_30d: this.counts.identitiesWithSessionsLast30Days,
      pam_usage_counted_at: countedAt.toISOString()
    };
  }
}
